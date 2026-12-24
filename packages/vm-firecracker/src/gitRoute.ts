// oxlint-disable effecttsgo/node-builtin-import -- git http-backend is a CGI program fed from Node's HTTP request and into its response.
/**
 * `git.t3.internal`: the thread's project repository, served by `git http-backend` under T3's
 * policy. The guest sees branches and remote-tracking refs, with `origin`'s default branch, fetched
 * first, in place of the host's. It may push only its thread's branch, which the host first sends
 * on to its push remote with its own credentials: a push that fails there is refused here.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";

import type { ThreadId } from "@t3tools/contracts";
import {
  addHostGitProject,
  hostGitConfig,
  hostGitEnv,
  type HostGitInspection,
  type HostGitLocation,
  inspectHostGit,
  inspectLocalRemote,
  refusedInspection,
} from "@t3tools/shared/hostGit";
import { hostGitRefusalEnglish } from "@t3tools/shared/hostGitRefusal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { answerText } from "./http.ts";
import type { Route, RouteRequest, VmNetworkPolicy } from "./VmProxy.ts";

export const GIT_ROUTE_HOST = "git.t3.internal";
const REPOSITORY_PATH = "/project.git";
/** The guest's clone URL. The thread, not the path, decides which repository it is. */
export const VM_GIT_REMOTE_URL = `http://${GIT_ROUTE_HOST}${REPOSITORY_PATH}`;

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

// Hide every ref, then show these again (later entries win): tags, stash, T3's checkpoint,
// handoff and review refs, and whatever else lives outside them can't be fetched, seen or pushed to.
const VISIBLE_REF_PREFIXES = ["refs/heads", "refs/remotes"];

/**
 * The refs a guest may see, as git config: `transfer` for the route (upload and receive pack),
 * `uploadpack` for a host fetch that must get no more than a guest could.
 */
export const hiddenRefsConfig = (
  section: "transfer" | "uploadpack",
): ReadonlyArray<readonly [string, string]> => [
  [`${section}.hideRefs`, "refs"],
  ...VISIBLE_REF_PREFIXES.map((prefix) => [`${section}.hideRefs`, `!${prefix}`] as const),
];

const SERVED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ...hiddenRefsConfig("transfer"),
  ["http.getanyfile", "false"],
  ["http.receivepack", "true"],
  ["receive.fsckObjects", "true"],
  ["receive.denyDeletes", "true"],
  // For `git push -o local-only`.
  ["receive.advertisePushOptions", "true"],
  // A thread may rewrite its branch (rebase onto a moved upstream); the upstream push stays a plain one.
  ["receive.denyNonFastForwards", "false"],
  ["receive.maxInputSize", "1g"],
  // The pre-receive hook lets a push reach only the project folder's own checkout, which Git then
  // updates when it is clean.
  ["receive.denyCurrentBranch", "updateInstead"],
];

const UPSTREAM_TIMEOUT_SECONDS = 60;
const HOST_ENV_FILE = "host-env";
const FORWARDED_FILE = "forwarded";

const PRE_RECEIVE = `#!/bin/sh
# Written by T3 Code: a VM thread may push only its own branch, never deleting it. The branch goes on
# to its push remote before the project's repository takes it, so a push that fails there fails here.
branch=$T3_PUSH_BRANCH
refused=0
refuse() {
  echo "T3 Code refused $1: $2" >&2
  refused=1
}
is_zero() {
  case $1 in *[!0]*) return 1 ;; esac
}
# The work tree that has the branch checked out, if any.
checked_out_in() {
  git worktree list --porcelain | awk -v ref="branch $1" '
    /^worktree / { path = substr($0, 10) }
    $0 == ref { print path; exit }'
}
# Checking out the guest's commit runs filters its .gitattributes picks (Git LFS fetches from a URL
# in its .lfsconfig), so a checkout is updated only without any.
has_filters() {
  git config --get-regexp '^filter\\..*\\.(smudge|process)$' >/dev/null
}
# Git refuses to update an unclean checkout only after this hook, when the remote would have the push.
can_update() {
  (unset GIT_DIR && cd "$1" &&
    git update-index -q --ignore-submodules --refresh &&
    git diff-files --quiet --ignore-submodules -- &&
    git diff-index --quiet --cached --ignore-submodules HEAD -- &&
    git read-tree -n -u -m HEAD "$2") >/dev/null 2>&1
}
pushed=
while read -r old new ref; do
  if [ -z "$branch" ]; then
    refuse "$ref" "this thread has no branch to push to."
  elif [ "$ref" != "refs/heads/$branch" ]; then
    refuse "$ref" "a VM thread can only push its own branch, $branch."
  elif is_zero "$new"; then
    refuse "$ref" "a VM thread cannot delete its branch."
  else
    work_tree=$(checked_out_in "$ref")
    if [ -n "$work_tree" ] && [ "$work_tree" != "$T3_PUSH_DIR" ]; then
      refuse "$ref" "$branch is checked out in another work tree on the host. Ask the user to switch that work tree to another branch, then push again."
    elif [ -n "$work_tree" ] && [ -n "$T3_PUSH_KEEPS_CHECKOUT" ]; then
      refuse "$ref" "$branch is checked out in the project folder, which holds workflows that run on the host, so a VM's push doesn't update it. Ask the user to switch that folder to another branch, then push again."
    elif [ -n "$work_tree" ] && has_filters; then
      refuse "$ref" "$branch is checked out in the project folder, and the project's Git config sets up checkout filters (such as Git LFS), which T3 Code won't run for a VM's commits. Ask the user to update the folder themselves."
    elif [ -n "$work_tree" ] && ! can_update "$work_tree" "$new"; then
      refuse "$ref" "$branch is checked out in the project folder, which has uncommitted changes or files this push would overwrite. Ask the user to commit or stash them, then push again."
    else
      pushed=$new
    fi
  fi
done
[ $refused = 0 ] && [ -n "$pushed" ] || exit $refused

local_only="To update $branch only in the project's repository on the host, for the user to push from there: git push -o local-only"
if [ "\${GIT_PUSH_OPTION_0-}" = local-only ]; then
  echo "T3 Code is updating $branch only in the project's repository on the host, as asked." >&2
  exit 0
fi
remote=$T3_PUSH_REMOTE
head=$T3_PUSH_HEAD
where=$remote
[ "$head" = "$branch" ] || where="$head on $remote"
reason=
case $T3_PUSH_REFUSED in
  default-branch)
    reason="This pull or merge request's branch is the repository's default branch, and T3 Code doesn't push to that. Ask the user to push it themselves, or to start a thread on a new branch." ;;
  no-record)
    reason="It is a pull or merge request's branch, and T3 Code has no record of where that request takes commits. Ask the user to choose Work on PR (or MR) for it again, then push again." ;;
  unsafe-remote)
    echo "T3 Code did not push $branch to $where, so it refused this push. $remote is a repository on the host whose Git config could run a project's files. Ask the user to push from the app, which shows why." >&2 ;;
esac
[ -z "$reason" ] || echo "T3 Code did not push $branch anywhere, so it refused this push. $reason" >&2
if [ -n "$T3_PUSH_REFUSED" ]; then
  echo "Your commits are still in the VM. $local_only" >&2
  exit 1
fi
if [ -z "$T3_PUSH_HAS_REMOTE" ]; then
  echo "T3 Code is updating $branch in the project's repository on the host. It has no $remote remote, so nothing was pushed upstream." >&2
  exit 0
fi
echo "T3 Code is pushing $branch to $where from the host." >&2
# From where a push in the project runs, so a relative remote URL resolves as it does there.
git_dir=$PWD
# Only this push sees the host's environment (credential helpers, ssh agent): sourcing the file
# sets "$@" to its NAME=value pairs. The guest's objects are still in quarantine, which Git needs
# told. The host's environment turns every hook off, and the option those of a remote on this
# computer: a guest must not be able to start any on the host.
output=$( (. "$T3_HOST_ENV_FILE" && cd "$T3_PUSH_DIR" && exec env -i "$@" LC_ALL=C GIT_DIR="$git_dir" \\
  \${GIT_QUARANTINE_PATH:+"GIT_QUARANTINE_PATH=$GIT_QUARANTINE_PATH"} \\
  \${GIT_OBJECT_DIRECTORY:+"GIT_OBJECT_DIRECTORY=$GIT_OBJECT_DIRECTORY"} \\
  \${GIT_ALTERNATE_OBJECT_DIRECTORIES:+"GIT_ALTERNATE_OBJECT_DIRECTORIES=$GIT_ALTERNATE_OBJECT_DIRECTORIES"} \\
  timeout -k 5 ${UPSTREAM_TIMEOUT_SECONDS} git push \\
  \${T3_PUSH_RECEIVE_PACK:+"--receive-pack=$T3_PUSH_RECEIVE_PACK"} "$remote" "$pushed:refs/heads/$head") 2>&1 >/dev/null)
status=$?
if [ $status = 0 ]; then
  : > "\${T3_HOST_ENV_FILE%/*}/${FORWARDED_FILE}"
  echo "T3 Code pushed $branch to $where." >&2
  exit 0
fi

# Git's own lines name the remote's URL, which can hold a token, and host paths, so they only pick a
# reason here.
said() {
  printf '%s\\n' "$output" | grep -v '^remote:' | grep -Eiq "$1"
}
if [ $status = 124 ] || [ $status = 137 ]; then
  reason="It didn't finish in ${UPSTREAM_TIMEOUT_SECONDS} seconds."
elif said 'could not read (Username|Password)|Authentication failed'; then
  reason="Git on the host has no working credentials for this HTTPS remote. Ask the user to set some up there, or to switch the remote to SSH (T3 Code's Flatpak has an SSH key of its own, in Settings → Source control & issues)."
elif said 'Permission denied \\('; then
  reason="The remote accepted none of the host's SSH keys. Ask the user to add the host's key to their account there (the Flatpak's is in Settings → Source control & issues)."
elif said 'Host key verification failed'; then
  reason="The host doesn't trust the remote's SSH host key. Ask the user to connect to it once with ssh."
elif said 'could not resolve host|failed to connect|connection (timed out|refused|reset)|network is unreachable'; then
  reason="The host could not reach the remote. Try again later."
elif said '^ *! \\[remote rejected\\]'; then
  reason="The remote rejected it."
elif said '^ *! \\[rejected\\]'; then
  reason="The remote's $head has commits this push doesn't, because someone else pushed or you rewrote commits, and T3 Code never force-pushes there."
elif said 'returned error: 403|^ERROR: Permission to|marked as read only'; then
  reason="The host's Git account may not push to this remote."
elif said 'not found|does not appear to be a git repository|does not exist'; then
  reason="The remote repository doesn't exist, or the host's Git account can't see it."
else
  reason="Git exited with $status."
fi
echo "T3 Code could not push $branch to $where, so it refused this push. $reason" >&2
# What a server itself answered says more, such as which rule a commit breaks. A remote on the host's
# own disk is left out: its answers name paths there.
case $(git remote get-url --push "$remote" 2>/dev/null) in
  file:* | /* | .*) ;;
  *:*)
    printf '%s\\n' "$output" |
      sed -nE -e 's/^remote: ?//p' -e 's/^(ERROR: )/\\1/p' -e 's/^fatal: remote error: //p' \\
        -e 's/^ *! \\[remote rejected\\].*(\\(.*\\))$/\\1/p' |
      sed -E -e 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/[:space:]]*@#\\1#g' -e 's/[[:space:]]+$//' -e '/^$/d' |
      tr -d '\\000-\\010\\013-\\037\\177' | cut -c 1-500 | head -n 40 |
      while IFS= read -r line; do printf '%s says: %s\\n' "$remote" "$line"; done >&2
    ;;
esac
echo "Your commits are still in the VM. $local_only" >&2
exit 1
`;

// A new VM's first checkout waits for this fetch, so an unreachable remote must not hold it long.
const REFRESH_TIMEOUT_SECONDS = 20;
const REFRESH_INTERVAL = Duration.seconds(10);

const POST_RECEIVE = `#!/bin/sh
# Written by T3 Code: records a forwarded push in the remote-tracking ref, as git push does. The push
# itself could not: Git takes no ref updates while a push's objects are in quarantine.
[ -e "\${T3_HOST_ENV_FILE%/*}/${FORWARDED_FILE}" ] || exit 0
while read -r old new ref; do
  if [ -n "$T3_PUSH_RECORDED" ]; then
    upstream=$(git for-each-ref --format='%(upstream:remotename) %(upstream:remoteref) %(upstream)' "$ref")
    tracking=\${upstream#"$T3_PUSH_REMOTE refs/heads/$T3_PUSH_HEAD "}
  else
    tracking=$(git -c push.default=current for-each-ref --format='%(push)' "$ref")
  fi
  case $tracking in
    refs/remotes/*) git update-ref "$tracking" "$new" >/dev/null 2>&1 ;;
  esac
done
exit 0
`;

const HOOKS = [
  ["pre-receive", PRE_RECEIVE],
  ["post-receive", POST_RECEIVE],
] as const;

// The host's own fetch and push run unattended: a prompt would hang them until the timeout.
const NON_INTERACTIVE_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export const configEnv = (entries: ReadonlyArray<readonly [string, string]>) => {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
};

/** The upstream push's environment, as a script that sets "$@" to its NAME=value pairs. */
const hostEnvScript = (
  hostEnv: Readonly<Record<string, string | undefined>>,
  inspection: HostGitInspection,
  platform: NodeJS.Platform,
) => {
  const pairs = Object.entries({
    ...hostEnv,
    ...hostGitEnv(hostEnv, inspection, platform),
    ...NON_INTERACTIVE_ENV,
  }).flatMap(([name, value]) =>
    value === undefined || !SHELL_NAME.test(name)
      ? []
      : [`'${`${name}=${value}`.replaceAll("'", "'\\''")}'`],
  );
  return `set -- ${pairs.join(" ")}\n`;
};

interface Endpoint {
  readonly pathInfo: string;
  readonly query: string;
  readonly push: boolean;
}

const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

/** Smart HTTP only: the dumb protocol's paths serve the object store as files, hidden refs' objects included. */
const endpointOf = (method: string, target: URL): Endpoint | undefined => {
  if (!target.pathname.startsWith(`${REPOSITORY_PATH}/`)) return undefined;
  const pathInfo = target.pathname.slice(REPOSITORY_PATH.length);
  if (method === "GET" && pathInfo === "/info/refs") {
    const service = target.searchParams.get("service");
    return service !== null && SERVICES.has(service)
      ? { pathInfo, query: `service=${service}`, push: false }
      : undefined;
  }
  if (method === "POST" && SERVICES.has(pathInfo.slice(1))) {
    return { pathInfo, query: "", push: pathInfo === "/git-receive-pack" };
  }
  return undefined;
};

/** CGI response headers: `Status: 404 Not Found` sets the status, the rest pass through. */
const parseCgiHead = (head: string) => {
  let status = 200;
  let statusMessage: string | undefined;
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() !== "status") {
      headers[name] = value;
      continue;
    }
    const match = /^(\d{3})\s*(.*)$/u.exec(value);
    if (match !== null) {
      status = Number(match[1]);
      statusMessage = match[2] || undefined;
    }
  }
  return { status, statusMessage, headers };
};

const REF_LINE = /^([0-9a-f]{40,64}) ([^\0\n]+)(\0[^\n]*)?\n?$/u;

/**
 * An upload-pack advertisement (protocol v0) in which `branch` is `origin`'s, as the host last
 * fetched it, and the host's own is `refs/remotes/host/<branch>`. Only names change: a client asks
 * for commits by id, and Git still checks those against the refs it serves.
 */
const withOriginBranch = (advertisement: Buffer, branch: string): Buffer => {
  // One character per byte, so packet lengths and any ref name's bytes survive.
  const text = advertisement.toString("latin1");
  const name = Buffer.from(branch).toString("latin1");
  const packets: Array<string | undefined> = [];
  for (let offset = 0; offset < text.length;) {
    const length = Number.parseInt(text.slice(offset, offset + 4), 16);
    if (length === 0) {
      packets.push(undefined);
      offset += 4;
      continue;
    }
    if (!(length >= 4) || offset + length > text.length) return advertisement;
    packets.push(text.slice(offset + 4, offset + length));
    offset += length;
  }
  const refs = packets.map((packet) => (packet === undefined ? null : REF_LINE.exec(packet)));
  const commitOf = (ref: string) => refs.find((match) => match?.[2] === ref)?.[1];
  const local = `refs/heads/${name}`;
  const kept = `refs/remotes/host/${name}`;
  const originCommit = commitOf(`refs/remotes/origin/${name}`);
  if (originCommit === undefined) return advertisement;
  const localCommit = commitOf(local);

  const renamed = packets.map((packet, index) => {
    const [, , ref, capabilities = ""] = refs[index] ?? [];
    const isOrigins =
      ref === local ||
      (ref === "HEAD" && capabilities.slice(1).split(" ").includes(`symref=HEAD:${local}`));
    return isOrigins ? `${originCommit} ${ref}${capabilities}\n` : packet;
  });
  const added =
    localCommit === undefined
      ? [`${originCommit} ${local}\n`]
      : commitOf(kept) === undefined
        ? [`${localCommit} ${kept}\n`]
        : [];
  renamed.splice(refs.findLastIndex((match) => match !== null) + 1, 0, ...added);
  return Buffer.from(
    renamed
      .map((packet) =>
        packet === undefined
          ? "0000"
          : `${(packet.length + 4).toString(16).padStart(4, "0")}${packet}`,
      )
      .join(""),
    "latin1",
  );
};

const CGI_HEAD_END = /\r?\n\r?\n/u;
const MAX_CGI_HEAD_BYTES = 64 * 1024;

/**
 * Runs `git http-backend` for one request, streaming both bodies, until it exits. With `rewrite`,
 * a successful response's body is collected and passed through it instead.
 */
const runBackend = Effect.fn("VmProxy.gitRoute.runBackend")(function* (input: {
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly env: Readonly<Record<string, string>>;
  readonly rewrite?: ((body: Buffer) => Buffer) | undefined;
}) {
  return yield* Effect.callback<void>((resume) => {
    const { request, response, rewrite } = input;
    const child = NodeChildProcess.spawn("git", ["http-backend"], {
      env: input.env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const failed = () => {
      if (response.headersSent) return void response.destroy();
      const text = "T3 Code could not serve this git request.\n";
      response.writeHead(502, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(text),
      });
      response.end(text);
    };
    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const text = head.toString("latin1");
      const end = CGI_HEAD_END.exec(text);
      if (end === null) {
        if (head.length > MAX_CGI_HEAD_BYTES) child.kill();
        return;
      }
      child.stdout.pause();
      child.stdout.off("data", onHead);
      const parsed = parseCgiHead(text.slice(0, end.index));
      response.writeHead(parsed.status, parsed.statusMessage, parsed.headers);
      const rest = head.subarray(end.index + end[0].length);
      if (rewrite !== undefined && parsed.status === 200) {
        const chunks: Array<Buffer> = [rest];
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.stdout.once("end", () => response.end(rewrite(Buffer.concat(chunks))));
        child.stdout.resume();
        return;
      }
      response.write(rest);
      child.stdout.pipe(response);
    };
    child.stdout.on("data", onHead);
    child.stdin.on("error", () => undefined);
    request.pipe(child.stdin);
    // The guest hung up: stop serving it.
    response.once("close", () => {
      if (child.exitCode === null) child.kill();
    });
    child.once("error", () => {
      failed();
      resume(Effect.void);
    });
    child.once("close", () => {
      if (!response.headersSent) failed();
      resume(Effect.void);
    });
    return Effect.sync(() => void child.kill());
  });
});

const runGitOutput = (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: Readonly<Record<string, string>> },
) => runOutput("git", args, options);

const runOutput = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: Readonly<Record<string, string | undefined>> },
) =>
  Effect.callback<{ readonly exitCode: number; readonly stdout: string }>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { ...options, encoding: "utf8" },
      (error, stdout) =>
        resume(
          Effect.succeed({
            exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : -1,
            stdout,
          }),
        ),
    );
    return Effect.sync(() => void child.kill());
  });

const inspectGit = (location: HostGitLocation) =>
  Effect.promise(() =>
    inspectHostGit(location).catch(() => refusedInspection({ reason: "config-check-failed" })),
  );

/** The environment of the host's own Git, which programs in a project folder must not get into. */
const plainGitEnv = (
  hostEnv: Readonly<Record<string, string | undefined>>,
  { environment }: HostGitInspection,
) => ({ PATH: environment.PATH ?? hostEnv.PATH ?? DEFAULT_PATH });

/** The same check without the user's own config, which these commands don't read. */
const inspectPlainGit = Effect.fn("VmProxy.gitRoute.inspectPlainGit")(function* (
  workspaceRoot: string,
  hostEnv: Readonly<Record<string, string | undefined>>,
) {
  return yield* inspectGit({
    cwd: workspaceRoot,
    platform: yield* HostProcess.Platform,
    env: { PATH: hostEnv.PATH ?? DEFAULT_PATH, GIT_CONFIG_GLOBAL: "" },
  });
});

const revParse = Effect.fn("VmProxy.gitRoute.revParse")(function* (
  workspaceRoot: string,
  env: Readonly<Record<string, string>>,
  option: "--git-common-dir" | "--show-toplevel",
) {
  const result = yield* runGitOutput(["rev-parse", "--path-format=absolute", option], {
    cwd: workspaceRoot,
    env,
  });
  const directory = result.stdout.replace(/\n$/u, "");
  return result.exitCode === 0 && directory !== "" ? directory : undefined;
});

/**
 * Where the hooks send the thread's branch, as their environment: the only place that chooses the
 * remote, so the one checked here is the one pushed to.
 */
const upstreamPushEnv = Effect.fn("VmProxy.gitRoute.upstreamPushEnv")(function* (input: {
  readonly branch: string;
  readonly repository: string;
  readonly pushDirectory: string;
  readonly env: Readonly<Record<string, string>>;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<Record<string, string>> {
  const { branch, pushDirectory: cwd, repository } = input;
  const configured = yield* runGitOutput(
    [
      "config",
      "-z",
      "--get-regexp",
      "^(remote\\.pushdefault|remote\\..*\\.url|branch\\..*\\.(pushremote|t3-push-target|t3-pull-request))$",
    ],
    { cwd, env: { ...input.env, GIT_DIR: repository } },
  );
  // The last of several values wins, as for Git.
  const config = new Map(
    configured.stdout.split("\0").map((entry) => {
      const end = entry.indexOf("\n");
      return end < 0 ? [entry, ""] : [entry.slice(0, end), entry.slice(end + 1)];
    }),
  );
  // A pull request's branch goes only to the head T3 Code recorded when it prepared the branch. Its
  // upstream says nothing: a new branch's can be origin/main.
  const recorded = config.get(`branch.${branch}.t3-push-target`);
  const target = /^(\S+) refs\/heads\/(.+)$/u.exec(recorded ?? "");
  if (
    target === null &&
    (recorded || config.has(`branch.${branch}.t3-pull-request`) || /^t3code[/-]pr-\d/u.test(branch))
  ) {
    return { T3_PUSH_REFUSED: recorded === "default-branch" ? "default-branch" : "no-record" };
  }
  // Otherwise the remote a plain git push of the branch on the host would use.
  const remote =
    target?.[1] ??
    config.get(`branch.${branch}.pushremote`) ??
    config.get("remote.pushdefault") ??
    "origin";
  const push = {
    T3_PUSH_REMOTE: remote,
    T3_PUSH_HEAD: target?.[2] ?? branch,
    ...(target === null ? {} : { T3_PUSH_RECORDED: "1" }),
  };
  if (!config.has(`remote.${remote}.url`)) return push;
  const hostEnv = { ...input.hostEnv, GIT_DIR: undefined };
  const listed = yield* runGitOutput(["remote", "get-url", "--push", "--all", "--", remote], {
    cwd,
    // What names the user's config files, and none of the credentials beside it.
    env: Object.fromEntries(
      Object.entries({ ...hostEnv, GIT_DIR: repository }).flatMap(([name, value]) =>
        value !== undefined && /^(?:PATH|HOME|XDG_CONFIG_HOME|GIT_DIR|GIT_CONFIG_.*)$/u.test(name)
          ? [[name, value]]
          : [],
      ),
    ),
  });
  const local = yield* Effect.promise(() =>
    inspectLocalRemote(
      { cwd, env: hostEnv, platform: input.platform },
      listed.stdout.split("\n").filter(Boolean),
    ).catch(() => ({ refusal: { reason: "config-check-failed" as const } })),
  );
  if (listed.exitCode !== 0 || "refusal" in local || "problem" in local) {
    return { ...push, T3_PUSH_REFUSED: "unsafe-remote" };
  }
  return {
    ...push,
    T3_PUSH_HAS_REMOTE: "1",
    ...(local.receivePack === undefined ? {} : { T3_PUSH_RECEIVE_PACK: local.receivePack }),
  };
});

/** The git directory the route serves for a project directory; `undefined` when it has none. */
export const servedGitDirectory = Effect.fn("VmProxy.gitRoute.servedGitDirectory")(function* (
  workspaceRoot: string,
  hostEnv: Readonly<Record<string, string | undefined>>,
) {
  const env = plainGitEnv(hostEnv, yield* inspectPlainGit(workspaceRoot, hostEnv));
  return yield* revParse(workspaceRoot, env, "--git-common-dir");
});

/** The commit checked out in a project directory; `undefined` without one. */
export const checkedOutCommit = Effect.fn("VmProxy.gitRoute.checkedOutCommit")(function* (
  workspaceRoot: string,
  hostEnv: Readonly<Record<string, string | undefined>>,
) {
  const result = yield* runGitOutput(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    cwd: workspaceRoot,
    env: plainGitEnv(hostEnv, yield* inspectPlainGit(workspaceRoot, hostEnv)),
  });
  const commit = result.stdout.trim();
  return result.exitCode === 0 && /^[0-9a-f]{40,64}$/u.test(commit) ? commit : undefined;
});

/**
 * Turns off every hook the repository's config defines (`hook.<name>.command`), so a guest's push
 * runs only T3's hooks; `undefined` when the config can't be read.
 */
const disableConfigHooks = Effect.fn("VmProxy.gitRoute.disableConfigHooks")(function* (
  repository: string,
  env: Readonly<Record<string, string>>,
) {
  const result = yield* runGitOutput(["config", "-z", "--name-only", "--get-regexp", "^hook\\."], {
    env: { ...env, GIT_DIR: repository },
  });
  // 1: no hook keys at all.
  if (result.exitCode !== 0 && result.exitCode !== 1) return undefined;
  const names = new Set(
    result.stdout
      .split("\0")
      .filter((key) => key.endsWith(".command") || key.endsWith(".event"))
      .map((key) => key.slice("hook.".length, key.lastIndexOf("."))),
  );
  return Array.from(names, (name) => [`hook.${name}.enabled`, "false"] as const);
});

/**
 * The default branch of the repository's `origin`, by its remote-tracking refs; `undefined`
 * without an `origin` or before anything was fetched from it.
 */
const originDefaultBranch = Effect.fn("VmProxy.gitRoute.originDefaultBranch")(function* (
  repository: string,
  env: Readonly<Record<string, string>>,
) {
  const inRepository = { env: { ...env, GIT_DIR: repository } };
  const remote = yield* runGitOutput(["config", "--get", "remote.origin.url"], inRepository);
  if (remote.exitCode !== 0) return undefined;
  const prefix = "refs/remotes/origin/";
  const refs = yield* runGitOutput(
    [
      "for-each-ref",
      "--format=%(refname) %(symref)",
      ...["HEAD", "main", "master"].map((name) => prefix + name),
    ],
    inRepository,
  );
  const found = new Map(
    refs.stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const space = line.indexOf(" ");
        return [line.slice(0, space), line.slice(space + 1)] as const;
      }),
  );
  const head = found.get(`${prefix}HEAD`);
  if (head?.startsWith(prefix)) return head.slice(prefix.length);
  // `git remote add` and a fetch leave no origin/HEAD.
  return ["main", "master"].find((name) => found.has(prefix + name));
});

export const makeGitRoute = Effect.fn("VmProxy.makeGitRoute")(function* (options: {
  readonly policy: (threadId: ThreadId) => Effect.Effect<VmNetworkPolicy>;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}): Effect.fn.Return<Route, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnv: Readonly<Record<string, string | undefined>> = {
    ...options.hostEnv,
    PATH: options.hostEnv.PATH ?? DEFAULT_PATH,
  };

  // Fresh per push, so nothing (a /tmp cleaner) can remove them between pushes. The host
  // environment goes in a file beside them, so receive-pack and the processes it starts never
  // hold it; only the pre-receive hook's upstream push reads it. The per-user runtime tmpfs
  // keeps that file off disk when a crash skips the cleanup.
  const writeHooks = Effect.fn("VmProxy.gitRoute.writeHooks")(function* (
    inspection: HostGitInspection,
  ) {
    const runtimeDirectory = hostEnv.XDG_RUNTIME_DIR;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-vm-git-hooks-",
      ...(runtimeDirectory ? { directory: runtimeDirectory } : {}),
    });
    for (const [name, script] of HOOKS) {
      const file = path.join(directory, name);
      yield* fs.writeFileString(file, script);
      yield* fs.chmod(file, 0o700);
    }
    yield* fs.writeFileString(
      path.join(directory, HOST_ENV_FILE),
      hostEnvScript(hostEnv, inspection, platform),
      { mode: 0o600 },
    );
    // Git silently skips a hook it can't execute (a noexec /tmp), which would let any push in.
    const runnable = yield* Effect.promise(() =>
      NodeFS.promises.access(path.join(directory, "pre-receive"), NodeFS.constants.X_OK).then(
        () => true,
        () => false,
      ),
    );
    return runnable ? directory : undefined;
  });

  const refreshes = new Map<string, { readonly lock: Semaphore.Semaphore; endedAt: number }>();

  /**
   * Brings `origin/<branch>` up to date with the host's credentials, as the upstream push uses
   * them: unattended, without hooks, its output kept on the host. It writes that one ref, whatever
   * the repository's refspecs say. A failure leaves the last fetched commit to serve.
   */
  const refreshOrigin = Effect.fn("VmProxy.gitRoute.refreshOrigin")(function* (
    repository: string,
    workspaceRoot: string,
    branch: string,
  ) {
    let refresh = refreshes.get(repository);
    if (refresh === undefined) {
      refresh = { lock: Semaphore.makeUnsafe(1), endedAt: -Infinity };
      refreshes.set(repository, refresh);
    }
    const state = refresh;
    yield* Semaphore.withPermit(
      state.lock,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now - state.endedAt < Duration.toMillis(REFRESH_INTERVAL)) return;
        // This Git reads the user's own config as well, which the request's check left out.
        const inspection = yield* inspectGit({
          cwd: workspaceRoot,
          platform,
          env: { ...hostEnv, GIT_DIR: undefined },
        });
        const { refusal } = inspection;
        if (refusal !== undefined) {
          return yield* Effect.logWarning(
            "Not fetching origin for a VM thread; it gets the last fetched commit",
            { reason: hostGitRefusalEnglish(refusal) },
          );
        }
        const cwd =
          (yield* revParse(workspaceRoot, plainGitEnv(hostEnv, inspection), "--show-toplevel")) ??
          repository;
        const { exitCode } = yield* runOutput(
          "timeout",
          [
            "-k",
            "5",
            String(REFRESH_TIMEOUT_SECONDS),
            "git",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-prune",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--refmap=",
            "origin",
            `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
          ],
          {
            cwd,
            env: {
              ...hostEnv,
              ...hostGitEnv(hostEnv, inspection, platform),
              ...NON_INTERACTIVE_ENV,
              GIT_DIR: repository,
            },
          },
        );
        state.endedAt = yield* Clock.currentTimeMillis;
        if (exitCode !== 0) {
          yield* Effect.logWarning(
            "Could not fetch origin for a VM thread; it gets the last fetched commit",
            { branch, exitCode },
          );
        }
      }),
    );
  });

  return Effect.fn("VmProxy.gitRoute")(
    function* ({ threadId, request, response, target, deny }: RouteRequest) {
      const endpoint = endpointOf(request.method ?? "", target);
      if (endpoint === undefined) {
        return yield* deny(`${GIT_ROUTE_HOST} only serves ${VM_GIT_REMOTE_URL} over smart HTTP`);
      }
      const { git } = yield* options.policy(threadId);
      if (git !== undefined) addHostGitProject(git.workspaceRoot);
      const missing = answerText(response, 404, "This thread's project has no git repository.\n");
      if (git === undefined) return yield* missing;
      // Only a push reads the user's own config, when it goes on to the remote.
      const inspection = yield* endpoint.push
        ? inspectGit({ cwd: git.workspaceRoot, platform, env: { ...hostEnv, GIT_DIR: undefined } })
        : inspectPlainGit(git.workspaceRoot, hostEnv);
      if (inspection.refusal !== undefined) {
        const reason = hostGitRefusalEnglish(inspection.refusal);
        return yield* answerText(response, 403, `${reason}\n`);
      }
      const baseEnv = plainGitEnv(hostEnv, inspection);
      const repository = yield* revParse(git.workspaceRoot, baseEnv, "--git-common-dir");
      if (repository === undefined) return yield* missing;
      const encoding = request.headers["content-encoding"];
      const env: Record<string, string> = {
        ...baseEnv,
        GIT_PROJECT_ROOT: repository,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: request.method ?? "",
        PATH_INFO: endpoint.pathInfo,
        QUERY_STRING: endpoint.query,
        // No HTTP_GIT_PROTOCOL: protocol v2 lets a client fetch any object by id, and with v0
        // only what the advertised refs reach can be fetched.
        ...(request.headers["content-type"] === undefined
          ? {}
          : { CONTENT_TYPE: request.headers["content-type"] }),
        ...(request.headers["content-length"] === undefined
          ? {}
          : { CONTENT_LENGTH: request.headers["content-length"] }),
        ...(encoding === undefined ? {} : { HTTP_CONTENT_ENCODING: encoding }),
      };
      if (!endpoint.push) {
        let rewrite: ((body: Buffer) => Buffer) | undefined;
        if (endpoint.query === "service=git-upload-pack") {
          const branch = yield* originDefaultBranch(repository, baseEnv);
          // A thread on the default branch itself pushes to the host's, so it sees that one.
          if (branch !== undefined && branch !== git.branch) {
            yield* refreshOrigin(repository, git.workspaceRoot, branch);
            rewrite = (body) => withOriginBranch(body, branch);
          }
        }
        return yield* runBackend({
          request,
          response,
          env: { ...env, ...configEnv(SERVED_CONFIG) },
          rewrite,
        });
      }
      const hooks = yield* writeHooks(inspection);
      const configHooksOff = yield* disableConfigHooks(repository, baseEnv);
      if (hooks === undefined || configHooksOff === undefined) {
        return yield* answerText(
          response,
          503,
          "T3 Code cannot run its push checks on this host, so it refuses pushes from VM threads.\n",
        );
      }
      // The work tree's top, where git resolves the remote's URL; a bare repository has none.
      const pushDirectory =
        (yield* revParse(git.workspaceRoot, baseEnv, "--show-toplevel")) ?? repository;
      yield* runBackend({
        request,
        response,
        env: {
          ...env,
          ...(yield* upstreamPushEnv({
            branch: git.branch ?? "",
            repository,
            pushDirectory,
            env: baseEnv,
            hostEnv: { ...hostEnv, ...inspection.environment },
            platform,
          })),
          PYTHONSAFEPATH: "1",
          ...configEnv([
            ...SERVED_CONFIG,
            ...hostGitConfig(inspection, ["pre-receive", "post-receive"]),
            ...configHooksOff,
            ["core.hooksPath", hooks],
          ]),
          T3_PUSH_BRANCH: git.branch ?? "",
          T3_PUSH_DIR: pushDirectory,
          T3_PUSH_KEEPS_CHECKOUT: (yield* (
            git.keepsCheckout?.(pushDirectory) ?? Effect.succeed(false)
          ))
            ? "1"
            : "",
          T3_HOST_ENV_FILE: path.join(hooks, HOST_ENV_FILE),
        },
      });
    },
    Effect.scoped,
    (effect, { response }) =>
      effect.pipe(
        Effect.catch(() =>
          answerText(response, 500, "T3 Code could not serve this git request.\n"),
        ),
      ),
  );
});
