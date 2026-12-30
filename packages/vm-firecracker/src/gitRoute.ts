// oxlint-disable effecttsgo/node-builtin-import -- git http-backend is a CGI program fed from Node's HTTP request and into its response.
/**
 * `git.t3.internal`: `git http-backend` over a scratch repository of just the refs the guest may
 * see. With a remote the project's repository only mirrors it, so a push goes there first, with
 * the host's credentials; without one, the project's own branches are served and pushed to.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmId } from "@t3tools/contracts/vm";
import {
  addHostGitProject,
  gitConfigEntriesEnv,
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import {
  branchesClash,
  branchesUnder,
  type BranchTarget,
  branchTarget,
  GIT_CONFIG_ARGS,
  type GitConfig,
  gitRefsArgs,
  defaultPushRemote,
  isPartialClone,
  mirroredBranches,
  mirrorPrefix,
  namedBranches,
  NON_INTERACTIVE_GIT_ENV,
  parseGitConfig,
  parseGitRefs,
  projectRemote,
  pushesElsewhere,
  pushMirrorPrefix,
  pushRepository,
  guessDefaultBranch,
  parseRemoteHead,
  type RemoteHeadRefs,
  remoteDefaultBranch,
  remoteHeadArgs,
  remoteHeadRefs,
  servedBranches,
  SEVERAL_REMOTES,
  targetMirrorRef,
  trackingRef,
  vmLocalOnlyPrefix,
  vmLocalOnlyRef,
  vmPassedSaveRef,
  VM_FILES_REFS,
  vmFilesPrefix,
  vmPushedRef,
  withAddresses,
  vmStartRef,
  vmThreadRefPrefix,
  vmUncommittedRef,
} from "./gitRefs.ts";
import { answerText } from "./http.ts";
import type { Route, RouteRequest, VmGitRepository, VmNetworkPolicy } from "./VmProxy.ts";
import type { VmSetupCommits } from "./VmRuntime.ts";

export const GIT_ROUTE_HOST = "git.t3.internal";
const REPOSITORY_PATH = "/project.git";
/** The guest's clone URL. The thread, not the path, decides which repository it is. */
export const VM_GIT_REMOTE_URL = `http://${GIT_ROUTE_HOST}${REPOSITORY_PATH}`;

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

/** Where the thread's branch starts in a new VM. */
export const VM_START_REF = "refs/t3/start";
/**
 * A commit on the start with what the project folder had uncommitted, whose files a new VM gets as
 * uncommitted ones. Never the start itself: the branch would contain it.
 */
export const VM_UNCOMMITTED_REF = "refs/t3/uncommitted";
const LOCAL_ONLY_REFS = "refs/t3/local-only";

const HEADS = "refs/heads/";

const SERVED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  // The objects are the user's, whose branches, stashes and reflogs this repository doesn't have:
  // maintenance here would take them for garbage.
  ["receive.autogc", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  // Nothing of a push but its objects and T3 Code's own refs is written there.
  ["receive.shallowUpdate", "false"],
  ["receive.updateServerInfo", "false"],
  // The tips of a repository whose objects the project borrows, which a push would be told of.
  ["core.alternateRefsCommand", "true"],
  // Keeps every pack whole in quarantine, for PRE_RECEIVE to tell what the push brought.
  ["receive.unpackLimit", "1"],
  ["transfer.unpackLimit", "1"],
  // The scratch repository has nothing else; this also stops a push from naming another ref.
  ["transfer.hideRefs", "refs"],
  ["transfer.hideRefs", "!refs/heads"],
  ["uploadpack.hideRefs", `!${VM_START_REF}`],
  ["uploadpack.hideRefs", `!${VM_UNCOMMITTED_REF}`],
  ["uploadpack.hideRefs", `!${LOCAL_ONLY_REFS}`],
  ["uploadpack.hideRefs", `!${VM_FILES_REFS}`],
  ["http.getanyfile", "false"],
  ["http.receivepack", "true"],
  ["receive.fsckObjects", "true"],
  ["receive.denyDeletes", "true"],
  // For `git push -o local-only`.
  ["receive.advertisePushOptions", "true"],
  // The hooks decide it, by what the guest has fetched.
  ["receive.denyNonFastForwards", "false"],
  ["receive.maxInputSize", "1g"],
];

const UPSTREAM_TIMEOUT_SECONDS = 60;
const HOST_ENV_FILE = "host-env";
const DECISION_FILE = "decision";

const LOCAL_ONLY_HINT = (branch: string) =>
  `Your commits are still in the VM. To save ${branch} in the project's repository on the host without pushing it anywhere, even after a rewrite: git push --force -o local-only`;

const PRE_RECEIVE = `#!/bin/sh
# Written by T3 Code, which has read the push and decided on it: this only carries the decision out.
# The branch goes to its remote before anything on the host records it, so a push that fails there
# fails here.
if [ -n "$T3_PUSH_REFUSAL" ]; then
  printf '%s\\n' "$T3_PUSH_REFUSAL" >&2
  exit 1
fi
new=
while read -r _ to ref; do
  # The request T3 Code read named one branch; Git must have read the same.
  if [ -n "$new" ] || [ "$ref" != "refs/heads/$T3_PUSH_BRANCH" ]; then
    echo "T3 Code refused $ref: it could not check this push." >&2
    exit 1
  fi
  new=$to
done
[ -n "$new" ] || exit 0
# Git takes a push that names any commit the project's object store has, and a pack may build on any
# object there, so a guest that knows an id could publish what it was never served. A push must bring
# all of what isn't in the branches it is served, in a pack that stands alone.
files=\${T3_HOST_ENV_FILE%/*}
unproven() {
  echo "T3 Code refused refs/heads/$T3_PUSH_BRANCH: the push lacks objects this VM was never served, or builds on them. Run git fetch origin, then push again." >&2
  exit 1
}
set -- "$GIT_QUARANTINE_PATH"/pack/*.pack
packed="0 0 0 0"
if [ -f "$1" ]; then packed=$(echo $(od -An -v -tu1 -j8 -N4 "$1")); fi
[ $# = 1 ] && [ "$packed" = "$T3_PUSH_OBJECTS" ] || unproven
git rev-list --objects --no-object-names "$new" --not --all > "$files/needed" 2>/dev/null || unproven
GIT_OBJECT_DIRECTORY=$GIT_QUARANTINE_PATH GIT_ALTERNATE_OBJECT_DIRECTORIES= \\
  git cat-file --batch-check='%(objectname)' < "$files/needed" > "$files/found" 2>/dev/null || unproven
if sed -n 's/ missing$//p' "$files/found" | LC_ALL=C sort > "$files/missing" && [ -s "$files/missing" ]; then
  # An old file brought back is no news to Git, which then needn't send it. Rare, and slow to check.
  git rev-list --objects --no-object-names --all 2>/dev/null | LC_ALL=C sort > "$files/served"
  [ -z "$(LC_ALL=C comm -23 "$files/missing" "$files/served")" ] || unproven
fi
decided() {
  printf %s "$1" > "\${T3_HOST_ENV_FILE%/*}/${DECISION_FILE}"
  exit
}
[ -z "$T3_PUSH_LOCAL_ONLY" ] || decided local-only
if [ -n "$T3_PUSH_TARGET_REFUSAL" ]; then
  printf '%s\\n%s\\n' "$T3_PUSH_TARGET_REFUSAL" "$T3_PUSH_HINT" >&2
  exit 1
fi
remote=$T3_PUSH_REMOTE
head=$T3_PUSH_HEAD
branch=$T3_PUSH_BRANCH
if [ -z "$remote" ]; then
  if [ -n "$T3_PUSH_OLD" ] && [ -z "$T3_PUSH_MAY_REWRITE" ] &&
    ! GIT_DIR=$T3_PUSH_REPOSITORY git merge-base --is-ancestor "$T3_PUSH_OLD" "$new" 2>/dev/null; then
    echo "T3 Code refused refs/heads/$branch: the project's $branch has commits this VM hasn't fetched. Run git fetch origin, then push again." >&2
    exit 1
  fi
  decided local
fi
where=$remote
[ "$head" = "$branch" ] || where="$head on $remote"
echo "T3 Code is pushing $branch to $where from the host." >&2
# From where a push in the project runs, so a relative remote URL resolves as it does there.
git_dir=$T3_PUSH_REPOSITORY
# Only this push sees the host's environment (credential helpers, ssh agent): sourcing the file
# sets "$@" to its NAME=value pairs. The guest's objects are still in quarantine, which Git needs
# told. The host's environment turns every hook off, and the option those of a remote on this
# computer: a guest must not be able to start any on the host.
output=$( (. "$T3_HOST_ENV_FILE" && cd "$T3_PUSH_DIR" && exec env -i "$@" LC_ALL=C GIT_DIR="$git_dir" \\
  \${GIT_QUARANTINE_PATH:+"GIT_QUARANTINE_PATH=$GIT_QUARANTINE_PATH"} \\
  \${GIT_OBJECT_DIRECTORY:+"GIT_OBJECT_DIRECTORY=$GIT_OBJECT_DIRECTORY"} \\
  \${GIT_ALTERNATE_OBJECT_DIRECTORIES:+"GIT_ALTERNATE_OBJECT_DIRECTORIES=$GIT_ALTERNATE_OBJECT_DIRECTORIES"} \\
  timeout -k 5 ${UPSTREAM_TIMEOUT_SECONDS} git push --no-follow-tags --no-recurse-submodules \\
  \${T3_PUSH_RECEIVE_PACK:+"--receive-pack=$T3_PUSH_RECEIVE_PACK"} \\
  \${T3_PUSH_LEASE:+"--force-with-lease=$T3_PUSH_LEASE"} "$remote" "$new:refs/heads/$head") 2>&1 >/dev/null)
status=$?
if [ $status = 0 ]; then
  echo "T3 Code pushed $branch to $where." >&2
  decided pushed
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
  reason="The remote's $head isn't what this VM last fetched, because someone else pushed to it or deleted it. Run git fetch origin, bring your work up to date with origin/$branch or decide to replace it, then push again."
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
case $(GIT_DIR=$T3_PUSH_REPOSITORY git remote get-url --push "$remote" 2>/dev/null) in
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
printf '%s\\n' "$T3_PUSH_HINT" >&2
exit 1
`;

// A new VM's first checkout waits for this fetch, so a slow remote must not hold it long: the
// fetch then goes on by itself, for the next request.
const REFRESH_WAIT = Duration.seconds(20);
const REFRESH_TIMEOUT_SECONDS = 600;
const ASK_TIMEOUT_SECONDS = 20;
const REFRESH_INTERVAL = Duration.seconds(10);
const MAINTENANCE_INTERVAL = Duration.hours(1);
const MAINTENANCE_STOP_WAIT = Duration.seconds(2);

// Runs once Git has taken the push's objects in, which no ref on the host may name before, and
// before the guest hears that the push succeeded.
const UPDATE = `#!/bin/sh
# Written by T3 Code: records what the push did in the project's repository.
decision=$(cat "\${T3_HOST_ENV_FILE%/*}/${DECISION_FILE}" 2>/dev/null)
branch=$T3_PUSH_BRANCH
new=$3
save=$T3_PUSH_LOCAL_ONLY_REF
GIT_DIR=$T3_PUSH_REPOSITORY
export GIT_DIR
case $decision in
  local-only)
    if git update-ref "$save" "$new" 2>/dev/null; then
      git update-ref -d "$T3_PUSH_PASSED_SAVE" 2>/dev/null
      echo "T3 Code saved $branch in the project's repository on the host, as asked. It isn't pushed anywhere." >&2
      exit 0
    fi
    echo "T3 Code could not save $branch in the project's repository on the host." >&2
    exit 1 ;;
  local)
    # Someone can have switched to it while the push came in.
    trees=$(git worktree list --porcelain 2>/dev/null) || trees="branch refs/heads/$branch"
    if printf '%s\\n' "$trees" | grep -Fxq "branch refs/heads/$branch"; then
      echo "$T3_PUSH_CHECKED_OUT" >&2
      exit 1
    fi
    if ! git update-ref "refs/heads/$branch" "$new" "$T3_PUSH_OLD" 2>/dev/null; then
      echo "T3 Code could not update $branch in the project's repository, because it changed meanwhile or another branch's name is in the way. Run git fetch origin, then push again." >&2
      exit 1
    fi
    echo "T3 Code updated $branch in the project's repository on the host, which has no remote." >&2 ;;
  # The remote has the push, so what follows is the host's own record of it.
  pushed)
    git update-ref "$T3_PUSH_MIRROR" "$new" >/dev/null 2>&1
    git update-ref "$T3_PUSH_TRACKING" "$new" >/dev/null 2>&1 ;;
  *) exit 1 ;;
esac
git update-ref "$T3_PUSH_PUSHED" "$new" >/dev/null 2>&1
if saved=$(git rev-parse --verify --quiet "$save"); then
  if git merge-base --is-ancestor "$saved" "$new" 2>/dev/null; then
    git update-ref -d "$save" "$saved" >/dev/null 2>&1
    git update-ref -d "$T3_PUSH_PASSED_SAVE" >/dev/null 2>&1
  else
    # A push of part of the saved work doesn't pass it by.
    git merge-base --is-ancestor "$new" "$saved" 2>/dev/null ||
      git update-ref "$T3_PUSH_PASSED_SAVE" "$saved" >/dev/null 2>&1
    echo "T3 Code keeps what git push -o local-only saved of $branch, because this push doesn't contain it. To get it: git fetch origin ${LOCAL_ONLY_REFS}/$branch" >&2
  fi
fi
exit 0
`;

const HOOKS = [
  ["pre-receive", PRE_RECEIVE],
  ["update", UPDATE],
] as const;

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
    ...NON_INTERACTIVE_GIT_ENV,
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

const CGI_HEAD_END = /\r?\n\r?\n/u;
const MAX_CGI_HEAD_BYTES = 64 * 1024;

/**
 * Adds `no-thin` to what receive-pack says it can do, for which Git has no setting. Without it, a
 * guest's Git sends packs that need objects of the host, which PRE_RECEIVE refuses.
 */
const withoutThinPacks = () => {
  let held: Buffer | undefined = Buffer.alloc(0);
  // `# service=git-receive-pack`, an empty packet, then the first ref with the capabilities.
  const rewritten = (body: Buffer) => {
    const packetEnd = (offset: number) =>
      offset + Number.parseInt(body.toString("latin1", offset, offset + 4), 16);
    const start = packetEnd(0) + 4;
    const end = packetEnd(start);
    const split = body.indexOf(0) + 1;
    if (!(body.length >= end) || split === 0 || split > end) return undefined;
    const packet = Buffer.concat([
      body.subarray(start + 4, split),
      Buffer.from("no-thin "),
      body.subarray(split, end),
    ]);
    const size = (packet.length + 4).toString(16).padStart(4, "0");
    return Buffer.concat([body.subarray(0, start), Buffer.from(size), packet, body.subarray(end)]);
  };
  return new NodeStream.Transform({
    transform(chunk: Buffer, _, done) {
      if (held === undefined) return done(null, chunk);
      held = Buffer.concat([held, chunk]);
      const body = rewritten(held);
      if (body !== undefined) held = undefined;
      done(null, body);
    },
    flush: (done) => done(null, held),
  });
};

/** Runs `git http-backend` for one request, streaming both bodies, until it exits. */
const runBackend = Effect.fn("VmProxy.gitRoute.runBackend")(function* (input: {
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly advertisesPush: boolean;
  readonly env: Readonly<Record<string, string>>;
}) {
  return yield* Effect.callback<void>((resume) => {
    const { request, response } = input;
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
      const body = input.advertisesPush ? withoutThinPacks() : response;
      if (body !== response) body.pipe(response);
      body.write(head.subarray(end.index + end[0].length));
      child.stdout.pipe(body);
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

interface RunOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}

const runGitOutput = (
  args: ReadonlyArray<string>,
  options: RunOptions & { readonly env: Readonly<Record<string, string>> },
) => runOutput("git", args, options);

const runOutput = (
  command: string,
  args: ReadonlyArray<string>,
  { stdin, ...options }: RunOptions,
) =>
  Effect.callback<{ readonly exitCode: number; readonly stdout: string }>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      // A big repository's refs are megabytes.
      { ...options, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) =>
        resume(
          Effect.succeed({
            exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : -1,
            stdout,
          }),
        ),
    );
    if (stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin);
    }
    return Effect.sync(() => void child.kill());
  });

/**
 * Git's maintenance, which leaves the work to programs of its own. Stopping it signals them all and
 * waits, so that each removes its locks before whatever stops the server kills what is left: a lock
 * that stays blocks the user's own Git.
 */
const runMaintenance = (options: RunOptions) =>
  Effect.callback<void>((resume) => {
    const child = NodeChildProcess.spawn("git", ["maintenance", "run", "--auto", "--quiet"], {
      ...options,
      detached: true,
      // Closed once the last of them is gone.
      stdio: ["ignore", "pipe", "ignore"],
    });
    child.stdout.resume();
    const ended = Effect.callback<void>((done) => {
      child.once("close", () => done(Effect.void));
    });
    child.once("error", () => resume(Effect.void));
    child.once("close", () => resume(Effect.void));
    return Effect.suspend(() => {
      const { pid } = child;
      if (pid === undefined) return Effect.void;
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        return Effect.void;
      }
      return ended.pipe(Effect.timeoutOption(MAINTENANCE_STOP_WAIT), Effect.asVoid);
    });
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

const REFUSED_TARGETS: Record<
  Extract<BranchTarget, { readonly kind: "refused" }>["reason"],
  string
> = {
  "default-branch":
    "This pull or merge request's branch is the repository's default branch, and T3 Code doesn't push to that. Ask the user to push it themselves, or to start a thread on a new branch.",
  "no-record":
    "It is a pull or merge request's branch, and T3 Code has no record of where that request takes commits. Ask the user to choose Work on PR (or MR) for it again, then push again.",
  "several-remotes": SEVERAL_REMOTES,
  "remote-gone":
    "It is a pull or merge request's branch, and the project no longer has the remote that request takes commits on. Ask the user to choose Work on PR (or MR) for it again, then push again.",
};

const readConfig = Effect.fn("VmProxy.gitRoute.readConfig")(function* (
  repository: string,
  env: Readonly<Record<string, string>>,
  hostEnv: Readonly<Record<string, string | undefined>>,
) {
  const { stdout } = yield* runGitOutput(GIT_CONFIG_ARGS, {
    cwd: repository,
    env: { ...env, GIT_DIR: repository },
  });
  const config = parseGitConfig(stdout);
  const project = projectRemote(config);
  if (project.kind !== "remote") return config;
  const { remote } = project;
  const addresses = yield* remoteAddresses({
    remote,
    repository,
    cwd: repository,
    hostEnv: { ...hostEnv, ...env },
  });
  return withAddresses(config, remote, addresses);
});

interface ServedRefs {
  readonly branches: ReadonlyMap<string, string>;
  readonly defaultBranch: string | undefined;
  /**
   * The project's default branch's commit, as its remote itself last said, or without a remote the
   * repository's HEAD. Never a guess: every thread's setup can be made from it.
   */
  readonly defaultCommit: string | undefined;
  /** Where the thread's branch starts in a new VM. */
  readonly start: string | undefined;
  /** What of the project folder comes on top of `start`, uncommitted. */
  readonly uncommitted: string | undefined;
  readonly localOnly: ReadonlyMap<string, string>;
  /** What threads of other VMs sent to this one, by their branch. */
  readonly files: ReadonlyMap<string, string>;
}

/**
 * Where a new VM's branch starts. Until the thread's first push that is its recorded start, even if
 * a remote has a branch of its name by now; after it, the branch, or the pushed commit once the
 * branch is gone. What was saved with `-o local-only` comes first, unless a later push went past it.
 */
const startOf = Effect.fn("VmProxy.gitRoute.startOf")(function* (input: {
  readonly vmId: VmId;
  readonly branch: string;
  readonly commits: ReadonlyMap<string, string>;
  readonly onServed: string | undefined;
  readonly pushed: string | undefined;
  readonly isAncestor: (ancestor: string, commit: string) => Effect.Effect<boolean>;
}): Effect.fn.Return<string | undefined> {
  const { vmId, branch, commits, onServed, pushed, isAncestor } = input;
  const recorded =
    pushed === undefined ? commits.get(vmStartRef(vmId, branch)) : (onServed ?? pushed);
  const start = recorded ?? onServed;
  const saved = commits.get(vmLocalOnlyRef(vmId, branch));
  if (saved === undefined || start === undefined) return saved ?? start;
  if (yield* isAncestor(saved, start)) return start;
  if (commits.get(vmPassedSaveRef(vmId, branch)) !== saved) return saved;
  return (yield* isAncestor(start, saved)) ? saved : start;
});

/** The refs a thread's guest gets. */
const servedRefs = Effect.fn("VmProxy.gitRoute.servedRefs")(function* (input: {
  readonly vmId: VmId;
  readonly branch: string | null;
  readonly repository: string;
  readonly config: GitConfig;
  readonly env: Readonly<Record<string, string>>;
  readonly inspection: HostGitInspection;
}): Effect.fn.Return<ServedRefs> {
  const { vmId, branch, repository, config, env } = input;
  const inRepository = { cwd: repository, env: { ...env, GIT_DIR: repository } };
  const listed = yield* runGitOutput(gitRefsArgs(vmThreadRefPrefix(vmId)), inRepository);
  const refs = parseGitRefs(listed.stdout);
  const { commits } = refs;
  const project = projectRemote(config);
  // Until the first fetch, the mirror is what the user's own fetches left.
  if (project.kind === "remote") {
    const prefix = mirrorPrefix(project.remote);
    const known = mirroredBranches(commits, project.remote);
    if (known.size > 0 && branchesUnder(commits, prefix).size === 0) {
      // Creates, since a fetch meanwhile brings newer ones.
      yield* runGitOutput(["update-ref", "--stdin"], {
        cwd: repository,
        // A repository's hooks can run on any change of its refs.
        env: { ...inRepository.env, ...configEnv(hostGitConfig(input.inspection)) },
        stdin: Array.from(known, ([name, commit]) => `create ${prefix}${name} ${commit}\n`).join(
          "",
        ),
      });
    }
  }
  const pushed = branch === null ? undefined : commits.get(vmPushedRef(vmId, branch));
  const { branches, own } = servedBranches(
    config,
    commits,
    branch === null ? undefined : { branch, pushed },
  );
  const head =
    project.kind === "remote"
      ? (remoteDefaultBranch(config, refs, project.remote) ??
        guessDefaultBranch(refs, project.remote))
      : (yield* runGitOutput(["symbolic-ref", "--quiet", "HEAD"], inRepository)).stdout
          .trim()
          .replace(HEADS, "");
  return {
    branches,
    defaultBranch: head !== undefined && branches.has(head) ? head : undefined,
    defaultCommit:
      project.kind === "remote"
        ? commits.get(remoteHeadRefs(config, project.remote)?.commit ?? "")
        : branchesUnder(commits, HEADS).get(head ?? ""),
    start:
      branch === null
        ? undefined
        : yield* startOf({
            vmId,
            branch,
            commits,
            onServed: own,
            pushed,
            isAncestor: (ancestor, commit) =>
              runGitOutput(["merge-base", "--is-ancestor", ancestor, commit], inRepository).pipe(
                Effect.map(({ exitCode }) => exitCode === 0),
              ),
          }),
    // Once a push or save has newer work, the folder's old files would undo it.
    uncommitted:
      branch === null || pushed !== undefined || commits.has(vmLocalOnlyRef(vmId, branch))
        ? undefined
        : commits.get(vmUncommittedRef(vmId, branch)),
    localOnly: namedBranches(commits, vmLocalOnlyPrefix(vmId)),
    files: namedBranches(commits, vmFilesPrefix(vmId)),
  };
});

interface PushCommand {
  readonly from: string;
  readonly to: string;
  readonly ref: string;
}

/** What T3 Code reads of a push before Git does. */
interface PushRequest {
  readonly commands: ReadonlyArray<PushCommand>;
  readonly localOnly: boolean;
  /** How many objects the pack holds, as the bytes of its header. */
  readonly objects: string;
}

const PUSH_COMMAND = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([^\0\n]+)(?:\0[^\n]*)?\n?$/u;
const MAX_PUSH_COMMANDS_BYTES = 256 * 1024;

const isZero = (commit: string) => /^0+$/u.test(commit);

/** The start of a push, up to its pack's header; undefined until all of that is there. */
const parsePush = (body: Buffer): PushRequest | "malformed" | undefined => {
  const commands: Array<PushCommand> = [];
  let takesOptions = false;
  let localOnly = false;
  let part: "commands" | "options" = "commands";
  for (let offset = 0; offset + 4 <= body.length;) {
    const size = body.toString("latin1", offset, offset + 4);
    const length = /^[0-9a-f]{4}$/iu.test(size) ? Number.parseInt(size, 16) : -1;
    if (length === 0) {
      offset += 4;
      // Git first asks with nothing whether it may push.
      if (commands.length === 0) return { commands, localOnly, objects: "" };
      if (part === "commands" && takesOptions) {
        part = "options";
        continue;
      }
      // Deleting takes no pack.
      if (commands.every(({ to }) => isZero(to))) return { commands, localOnly, objects: "" };
      if (body.length < offset + 12) return undefined;
      return body.toString("latin1", offset, offset + 4) === "PACK"
        ? { commands, localOnly, objects: body.subarray(offset + 8, offset + 12).join(" ") }
        : "malformed";
    }
    if (length <= 4) return "malformed";
    if (offset + length > body.length) return undefined;
    const packet = body.toString("utf8", offset + 4, offset + length);
    offset += length;
    if (part === "options") {
      localOnly ||= packet.trimEnd() === "local-only";
      continue;
    }
    const command = PUSH_COMMAND.exec(packet);
    if (command !== null) {
      if (commands.length === 0) takesOptions = / push-options(?: |$)/mu.test(packet);
      commands.push({ from: command[1]!, to: command[2]!, ref: command[3]! });
    } else if (!packet.startsWith("shallow ")) return "malformed";
  }
  return undefined;
};

/** Reads the start of a push and puts what it read back, for Git to read the same bytes. */
const readPush = (request: NodeHttp.IncomingMessage) =>
  Effect.callback<PushRequest | "malformed">((resume) => {
    let read = Buffer.alloc(0);
    const finish = (push: PushRequest | "malformed") => {
      stop();
      resume(Effect.succeed(push));
    };
    const onData = (chunk: Buffer) => {
      read = Buffer.concat([read, chunk]);
      const push =
        parsePush(read) ??
        (read.length > MAX_PUSH_COMMANDS_BYTES ? ("malformed" as const) : undefined);
      if (push === undefined) return;
      request.pause();
      request.unshift(read);
      finish(push);
    };
    const onEnd = () => finish("malformed");
    const stop = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onEnd);
      request.off("close", onEnd);
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onEnd);
    request.once("close", onEnd);
    return Effect.sync(stop);
  });

/** Why a push can't be taken whatever it is for, or the branch it is to. */
const pushedBranch = Effect.fn("VmProxy.gitRoute.pushedBranch")(function* (
  commands: ReadonlyArray<PushCommand>,
  branches: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string>>,
) {
  const [command] = commands;
  if (command === undefined) return { refusal: "T3 Code could not check this push." };
  if (commands.length > 1) {
    return { refusal: "T3 Code takes one branch per push from a VM. Push them one at a time." };
  }
  const { from, to, ref } = command;
  const refuse = (reason: string) => ({ refusal: `T3 Code refused ${ref}: ${reason}` });
  if (!ref.startsWith(HEADS)) return refuse("a VM thread can only push branches.");
  if (isZero(to)) return refuse("a VM thread cannot delete branches.");
  const branch = ref.slice(HEADS.length);
  const valid = yield* runGitOutput(["check-ref-format", ref], { env });
  if (valid.exitCode !== 0 || /^-|^HEAD$|\ufffd/u.test(branch)) {
    return refuse("Git doesn't take this as a branch's name.");
  }
  // Git would refuse these two itself, but only after the branch went to its remote.
  if ((branches.get(branch) ?? "") !== (isZero(from) ? "" : from)) {
    return refuse(`${branch} changed meanwhile. Run git fetch origin, then push again.`);
  }
  for (const name of branches.keys()) {
    if (branchesClash(name, branch)) {
      return refuse(`there is a branch ${name}, so Git can't have one of this name.`);
    }
  }
  return { branch };
});

/** Whether any work tree of the repository has the branch checked out. */
const isCheckedOut = Effect.fn("VmProxy.gitRoute.isCheckedOut")(function* (
  repository: string,
  env: Readonly<Record<string, string>>,
  branch: string,
) {
  const listed = yield* runGitOutput(["worktree", "list", "--porcelain"], {
    cwd: repository,
    env: { ...env, GIT_DIR: repository },
  });
  return listed.exitCode !== 0 || listed.stdout.split("\n").includes(`branch ${HEADS}${branch}`);
});

/** What of the host's environment names the user's config, and none of the credentials beside it. */
const userConfigEnv = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) =>
      /^(?:PATH|HOME|XDG_CONFIG_HOME|GIT_DIR|GIT_CONFIG_.*)$/u.test(name),
    ),
  );

/** A remote's addresses, as the user's own Git config rewrites them. */
const remoteAddresses = Effect.fn("VmProxy.gitRoute.remoteAddresses")(function* (input: {
  readonly remote: string;
  readonly repository: string;
  readonly cwd: string;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}) {
  const env = userConfigEnv({ ...input.hostEnv, GIT_DIR: input.repository });
  const list = (...options: ReadonlyArray<string>) =>
    runOutput("git", ["remote", "get-url", ...options, "--all", "--", input.remote], {
      cwd: input.cwd,
      env,
    }).pipe(Effect.map(({ stdout }) => stdout.split("\n").filter(Boolean)));
  return yield* Effect.all(
    { fetch: list().pipe(Effect.map(([first]) => first)), push: list("--push") },
    { concurrency: "unbounded" },
  );
});

/** Whether the host may push to these addresses, and how the receiving side starts on its disk. */
const inspectAddresses = (
  addresses: ReadonlyArray<string>,
  location: HostGitLocation,
): Effect.Effect<{ readonly safe: boolean; readonly receivePack?: string | undefined }> =>
  addresses.length === 0
    ? Effect.succeed({ safe: false })
    : Effect.promise(() =>
        inspectLocalRemote(location, addresses).catch(() => ({
          refusal: { reason: "config-check-failed" as const },
        })),
      ).pipe(
        Effect.map((local) =>
          "refusal" in local || "problem" in local
            ? { safe: false }
            : { safe: true, receivePack: local.receivePack },
        ),
      );

/** The git directory the route serves for a project directory; `undefined` when it has none. */
export const servedGitDirectory = Effect.fn("VmProxy.gitRoute.servedGitDirectory")(function* (
  workspaceRoot: string,
  hostEnv: Readonly<Record<string, string | undefined>>,
) {
  const env = plainGitEnv(hostEnv, yield* inspectPlainGit(workspaceRoot, hostEnv));
  return yield* revParse(workspaceRoot, env, "--git-common-dir");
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

/** What a new disk's layer is built from. */
export interface ServedRepository {
  /** A repository of only what a guest may fetch, while the scope lasts. */
  readonly directory: string;
  /** The commit to check out: the default branch's, or any branch's without one. */
  readonly commit: string;
  /** Whether files may be missing, which fails a fetch from it. */
  readonly partial: boolean;
}

export const makeGitRoute = Effect.fn("VmProxy.makeGitRoute")(function* (options: {
  readonly policy: (threadId: ThreadId) => Effect.Effect<VmNetworkPolicy>;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const hostEnv: Readonly<Record<string, string | undefined>> = {
    ...options.hostEnv,
    PATH: options.hostEnv.PATH ?? DEFAULT_PATH,
  };

  // The per-user runtime tmpfs keeps the files off disk when a crash skips the cleanup.
  const makeScratch = (prefix: string) =>
    fs.makeTempDirectoryScoped({
      prefix,
      ...(hostEnv.XDG_RUNTIME_DIR ? { directory: hostEnv.XDG_RUNTIME_DIR } : {}),
    });

  // Fresh per push, so nothing (a /tmp cleaner) can remove them between pushes. The host
  // environment goes in a file beside them, so receive-pack and the processes it starts never
  // hold it; only the pre-receive hook's upstream push reads it.
  const writeHooks = Effect.fn("VmProxy.gitRoute.writeHooks")(function* (
    inspection: HostGitInspection,
  ) {
    const directory = yield* makeScratch("t3-vm-git-hooks-");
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

  /**
   * The repository Git serves: the refs of `served` over the project's objects. The objects are
   * linked, not an alternate, whose own refs Git would tell a pushing guest about. Git must run
   * nothing here that deletes objects, since it sees few of the refs that need them.
   */
  const writeServed = Effect.fn("VmProxy.gitRoute.writeServed")(function* (
    repository: string,
    env: Readonly<Record<string, string>>,
    served: ServedRefs,
  ) {
    const directory = yield* makeScratch("t3-vm-git-");
    const format = yield* runGitOutput(["rev-parse", "--show-object-format"], {
      cwd: repository,
      env: { ...env, GIT_DIR: repository },
    });
    yield* fs.makeDirectory(path.join(directory, "refs"));
    yield* fs.symlink(path.join(repository, "objects"), path.join(directory, "objects"));
    const shallow = path.join(repository, "shallow");
    if (yield* fs.exists(shallow)) yield* fs.copyFile(shallow, path.join(directory, "shallow"));
    yield* fs.writeFileString(
      path.join(directory, "config"),
      format.stdout.trim() === "sha256"
        ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
        : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
    );
    yield* fs.writeFileString(
      path.join(directory, "HEAD"),
      `ref: ${HEADS}${served.defaultBranch ?? "main"}\n`,
    );
    const refs = [
      ...Array.from(served.branches, ([name, commit]) => [`${HEADS}${name}`, commit] as const),
      ...Array.from(
        served.localOnly,
        ([name, commit]) => [`${LOCAL_ONLY_REFS}/${name}`, commit] as const,
      ),
      ...Array.from(
        served.files,
        ([name, commit]) => [`${VM_FILES_REFS}/${name}`, commit] as const,
      ),
      ...(served.start === undefined ? [] : [[VM_START_REF, served.start] as const]),
      ...(served.uncommitted === undefined
        ? []
        : [[VM_UNCOMMITTED_REF, served.uncommitted] as const]),
    ];
    yield* fs.writeFileString(
      path.join(directory, "packed-refs"),
      refs.map(([ref, commit]) => `${commit} ${ref}\n`).join(""),
    );
    return directory;
  });

  const refreshes = new Map<
    string,
    {
      running: Deferred.Deferred<void> | undefined;
      startedAt: number;
      endedAt: number;
      stale: boolean;
    }
  >();
  const refreshOf = (repository: string, remote: string, pattern: string, pushes: boolean) => {
    const key = [repository, remote, pattern, String(pushes)].join("\0");
    let refresh = refreshes.get(key);
    if (refresh === undefined) {
      refresh = { running: undefined, startedAt: -Infinity, endedAt: -Infinity, stale: false };
      refreshes.set(key, refresh);
    }
    return refresh;
  };

  /** The environment of the host's own fetch and push: its credentials, no hooks, no prompts. */
  const networkEnv = (
    inspection: HostGitInspection,
    repository: string,
    config: ReadonlyArray<readonly [string, string]>,
  ) => {
    const env = {
      ...hostEnv,
      ...hostGitEnv(hostEnv, inspection, platform),
      ...NON_INTERACTIVE_GIT_ENV,
      GIT_DIR: repository,
    };
    return { ...env, ...gitConfigEntriesEnv(env, config, platform) };
  };

  /**
   * Records which branch the HEAD just fetched names. A fetch brings only its commit, which most
   * often one branch has; the remote is asked where several do and it isn't known, or `askTies`.
   */
  const recordDefaultBranch = Effect.fn("VmProxy.gitRoute.recordDefaultBranch")(function* (input: {
    readonly repository: string;
    readonly remote: string;
    readonly head: RemoteHeadRefs;
    readonly askTies: boolean;
    readonly inspection: HostGitInspection;
    readonly network: RunOptions;
  }) {
    const { repository, remote, head, inspection, network } = input;
    const prefix = mirrorPrefix(remote);
    const inRepository = {
      cwd: repository,
      env: {
        ...plainGitEnv(hostEnv, inspection),
        GIT_DIR: repository,
        // A repository's hooks can run on any change of its refs.
        ...configEnv(hostGitConfig(inspection)),
      },
    };
    const { commits, symrefs } = parseGitRefs(
      (yield* runGitOutput(gitRefsArgs(), inRepository)).stdout,
    );
    const branches = branchesUnder(commits, prefix);
    const commit = commits.get(head.commit);
    const holders = Array.from(branches).flatMap(([name, at]) => (at === commit ? [name] : []));
    const recorded = symrefs.get(head.branch)?.slice(prefix.length);
    const known = holders.find((name) => name === recorded);
    let name: string | undefined;
    if (commit === undefined) name = undefined;
    else if (holders.length === 1) [name] = holders;
    else if (known !== undefined && !input.askTies) name = known;
    else {
      const asked = yield* runOutput(
        "timeout",
        ["-k", "5", String(ASK_TIMEOUT_SECONDS), "git", ...remoteHeadArgs(remote)],
        network,
      );
      const answer = asked.exitCode === 0 ? parseRemoteHead(asked.stdout) : undefined;
      name =
        answer === undefined ? known : answer !== null && branches.has(answer) ? answer : undefined;
    }
    if (name !== undefined && name === recorded) return;
    yield* runGitOutput(
      name === undefined
        ? ["symbolic-ref", "--quiet", "--delete", head.branch]
        : ["symbolic-ref", head.branch, `${prefix}${name}`],
      inRepository,
    );
  });

  /**
   * Fetches a remote's branches with the host's credentials, as the upstream push uses them:
   * unattended, without hooks, its output kept on the host. It writes only T3 Code's mirror,
   * whatever the repository's refspecs say. A failure leaves the last fetch to serve.
   */
  const fetchRemote = Effect.fn("VmProxy.gitRoute.fetchRemote")(function* (
    repository: string,
    workspaceRoot: string,
    remote: string,
    pattern: string,
    pushes: boolean,
    head: RemoteHeadRefs | undefined,
    askTies: boolean,
  ) {
    // This Git reads the user's own config as well, which the request's check left out.
    const inspection = yield* inspectGit({
      cwd: workspaceRoot,
      platform,
      env: { ...hostEnv, GIT_DIR: undefined },
    });
    const { refusal } = inspection;
    if (refusal !== undefined) {
      return yield* Effect.logWarning(
        "Not fetching a remote for a VM thread; it gets the last fetch",
        { remote, reason: hostGitRefusalEnglish(refusal) },
      );
    }
    const cwd =
      (yield* revParse(workspaceRoot, plainGitEnv(hostEnv, inspection), "--show-toplevel")) ??
      repository;
    const source = pushes
      ? pushRepository(
          remote,
          yield* remoteAddresses({
            remote,
            repository,
            cwd,
            hostEnv: { ...hostEnv, ...inspection.environment },
          }),
        )
      : { name: remote, config: [] };
    const env = networkEnv(inspection, repository, source.config);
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
        "--prune",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--refmap=",
        source.name,
        `+${HEADS}${pattern}:${pushes ? pushMirrorPrefix(remote) : mirrorPrefix(remote)}${pattern}`,
        // A pattern, since a remote whose HEAD names no branch would fail the fetch of a plain HEAD.
        // This one removes the ref then, so what that HEAD named before is not used on.
        ...(head === undefined ? [] : [`+HEAD*:${head.commit}*`]),
      ],
      { cwd, env },
    );
    if (exitCode === 0) {
      if (head !== undefined) {
        yield* recordDefaultBranch({
          repository,
          remote,
          head,
          askTies,
          inspection,
          network: { cwd, env },
        });
      }
      return { cwd, env: userConfigEnv(env) };
    } else {
      yield* Effect.logWarning("Could not fetch a remote for a VM thread; it gets the last fetch", {
        remote,
        exitCode,
      });
    }
  });

  const maintainedAt = new Map<string, number>();

  /**
   * The maintenance `git fetch` would start, without which every push leaves a pack behind. It runs
   * in the project's repository, which has all the refs of its objects. Yet it deletes none: a guest
   * may be fetching, or building a push on, what the mirror just dropped. So there can be more than
   * Git wants for good, and only the interval keeps it from starting after every fetch.
   */
  const maintain = Effect.fn("VmProxy.gitRoute.maintain")(function* (
    repository: string,
    options: RunOptions & { readonly cwd: string },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = maintainedAt.get(repository) ?? -Infinity;
    if (now - last < Duration.toMillis(MAINTENANCE_INTERVAL)) return;
    const setting = (type: string, key: string) =>
      runOutput("git", ["config", `--type=${type}`, "--get", key], options).pipe(
        Effect.map(({ stdout }) => stdout.trim()),
      );
    const wanted =
      (yield* setting("bool", "maintenance.auto")) || (yield* setting("int", "gc.auto"));
    if (wanted === "false" || wanted === "0" || wanted.startsWith("-")) return;
    maintainedAt.set(repository, now);
    yield* runMaintenance({
      ...options,
      env: {
        ...options.env,
        ...gitConfigEntriesEnv(
          options.env,
          [
            ["gc.pruneExpire", "never"],
            // In the app's sandbox, a work tree the user has elsewhere looks deleted.
            ["gc.worktreePruneExpire", "never"],
            // Detached, it would outlive the server, or be killed with it and leave its locks.
            ["maintenance.autoDetach", "false"],
            ["gc.autoDetach", "false"],
          ],
          platform,
        ),
      },
    });
  });

  const refresh = Effect.fn("VmProxy.gitRoute.refresh")(function* (
    repository: string,
    workspaceRoot: string,
    remote: string,
    pattern: string,
    pushes: boolean,
    /** Fetches whatever the interval, unless a fetch started since. */
    since: number | undefined,
    head?: RemoteHeadRefs,
    askTies = false,
  ) {
    const state = refreshOf(repository, remote, pattern, pushes);
    if (since !== undefined && state.startedAt < since) {
      // It may have asked the remote before what is wanted was there.
      if (state.running !== undefined) {
        const ended = yield* Deferred.await(state.running).pipe(Effect.timeoutOption(REFRESH_WAIT));
        if (Option.isNone(ended)) return;
      }
      if (state.startedAt < since) state.endedAt = -Infinity;
    }
    const now = yield* Clock.currentTimeMillis;
    if (state.running === undefined) {
      if (now - state.endedAt < Duration.toMillis(REFRESH_INTERVAL)) return;
      const running = Deferred.makeUnsafe<void>();
      // A guest that hangs up here must not leave a fetch marked as running.
      yield* Effect.uninterruptibleMask((restore) => {
        state.running = running;
        state.startedAt = now;
        state.stale = false;
        return restore(
          fetchRemote(repository, workspaceRoot, remote, pattern, pushes, head, askTies),
        ).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const ended = yield* Clock.currentTimeMillis;
              state.running = undefined;
              state.endedAt = state.stale ? -Infinity : ended;
              yield* Deferred.succeed(running, undefined);
            }),
          ),
          // No request waits for this.
          Effect.flatMap((fetched) =>
            fetched === undefined ? Effect.void : restore(maintain(repository, fetched)),
          ),
          Effect.forkIn(scope),
        );
      });
    }
    // Counted from its start: a new VM and its guest's first fetch don't both wait on a slow remote.
    const left = Duration.toMillis(REFRESH_WAIT) - (now - state.startedAt);
    if (state.running !== undefined && left > 0) {
      yield* Deferred.await(state.running).pipe(Effect.timeoutOption(left));
    }
  });

  /** Brings what the guest is served up to date, as far as the remotes answer in time. */
  const refreshServed = Effect.fn("VmProxy.gitRoute.refreshServed")(function* (
    repository: string,
    git: VmGitRepository,
    config: GitConfig,
    since?: number,
  ) {
    const project = projectRemote(config);
    if (project.kind !== "remote") return;
    // Where pushes go, and which branches of it a guest gets.
    const pushes = new Map<string, string>();
    const target = git.branch === null ? undefined : branchTarget(config, git.branch);
    // A pattern, unlike the name alone, also takes a branch that is gone or not there yet.
    if (target?.kind === "remote") pushes.set(target.remote, `${target.head}*`);
    pushes.set(defaultPushRemote(config, project.remote), "*");
    yield* Effect.all(
      [
        refresh(
          repository,
          git.workspaceRoot,
          project.remote,
          "*",
          false,
          since,
          remoteHeadRefs(config, project.remote),
        ),
        ...Array.from(pushes).flatMap(([remote, pattern]) =>
          pushesElsewhere(config, remote)
            ? [refresh(repository, git.workspaceRoot, remote, pattern, true, since)]
            : [],
        ),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });

  const extraFetches = new Map<string, number>();

  /**
   * `served` of a thread, after another fetch when its branch isn't there: it can have been pushed
   * since the last one started.
   */
  const servedWithBranch = Effect.fnUntraced(function* (
    vmId: VmId,
    served: Effect.Effect<ServedRefs>,
    askedAt: number,
    repository: string,
    git: VmGitRepository,
    config: GitConfig,
  ) {
    const found = yield* served;
    if (git.branch === null || found.start !== undefined) return found;
    // A guest that asks again and again must not have the host fetch as often. Each of a VM's
    // branches waits for its own turn.
    const key = `${vmId}\n${git.branch}`;
    const last = extraFetches.get(key);
    if (last !== undefined && askedAt - last < Duration.toMillis(REFRESH_INTERVAL)) {
      return found;
    }
    extraFetches.set(key, askedAt);
    yield* refreshServed(repository, git, config, askedAt);
    return yield* served;
  });

  /**
   * The branch's commit on the repository a push goes to: null when it has none, undefined when it
   * can't say. Asked at each push, since the mirror may lack the branch or be of another repository.
   */
  const commitThere = Effect.fn("VmProxy.gitRoute.commitThere")(function* (input: {
    readonly head: string;
    readonly name: string;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  }) {
    const ref = `${HEADS}${input.head}`;
    const { exitCode, stdout } = yield* runOutput(
      "timeout",
      ["-k", "5", String(ASK_TIMEOUT_SECONDS), "git", "ls-remote", "--quiet", input.name, ref],
      input,
    );
    if (exitCode !== 0) return undefined;
    const line = stdout.split("\n").find((candidate) => candidate.endsWith(`\t${ref}`));
    return line?.split("\t")[0] ?? null;
  });

  /** The push's decision, as the environment of its hooks. */
  const pushEnv = Effect.fn("VmProxy.gitRoute.pushEnv")(function* (input: {
    readonly vmId: VmId;
    readonly git: VmGitRepository;
    readonly push: PushRequest;
    readonly repository: string;
    readonly config: GitConfig;
    readonly served: ServedRefs;
    readonly env: Readonly<Record<string, string>>;
    readonly inspection: HostGitInspection;
  }): Effect.fn.Return<Record<string, string>> {
    const { vmId, git, push, repository, config, served, env, inspection } = input;
    const pushed = yield* pushedBranch(push.commands, served.branches, env);
    if (pushed.refusal !== undefined) return { T3_PUSH_REFUSAL: pushed.refusal };
    const { branch } = pushed;
    const target = branchTarget(config, branch);
    const common = {
      T3_PUSH_BRANCH: branch,
      T3_PUSH_REPOSITORY: repository,
      T3_PUSH_OBJECTS: push.objects,
      T3_PUSH_LOCAL_ONLY_REF: vmLocalOnlyRef(vmId, branch),
      T3_PUSH_PASSED_SAVE: vmPassedSaveRef(vmId, branch),
      T3_PUSH_PUSHED: vmPushedRef(vmId, branch),
      T3_PUSH_HINT: LOCAL_ONLY_HINT(branch),
    };
    if (push.localOnly) {
      const saved = served.localOnly.get(branch);
      return saved === undefined || (yield* git.guestHasCommit(saved))
        ? { ...common, T3_PUSH_LOCAL_ONLY: "1" }
        : {
            T3_PUSH_REFUSAL: `T3 Code refused refs/heads/${branch}: what git push -o local-only saved of it before has commits this VM doesn't have. Get them first: git fetch origin ${LOCAL_ONLY_REFS}/${branch}`,
          };
    }
    const refused = (text: string) => ({ ...common, T3_PUSH_TARGET_REFUSAL: text });
    if (target.kind === "refused") {
      return refused(
        `T3 Code did not push ${branch} anywhere, so it refused this push. ${REFUSED_TARGETS[target.reason]}`,
      );
    }
    if (target.kind === "local") {
      const checkedOut = `T3 Code refused refs/heads/${branch}: ${branch} is checked out in the project folder or another work tree on the host. Push to another branch, or ask the user to switch that folder to another branch, then push again.`;
      if (yield* isCheckedOut(repository, env, branch)) return refused(checkedOut);
      const old = served.branches.get(branch);
      return {
        ...common,
        T3_PUSH_OLD: old ?? "",
        T3_PUSH_CHECKED_OUT: checkedOut,
        T3_PUSH_MAY_REWRITE: old === undefined || (yield* git.guestHasCommit(old)) ? "1" : "",
      };
    }
    const { remote, head } = target;
    // The work tree's top, where git resolves the remote's URL; a bare repository has none.
    const pushDirectory =
      (yield* revParse(git.workspaceRoot, env, "--show-toplevel")) ?? repository;
    const gitEnv = { ...hostEnv, ...inspection.environment, GIT_DIR: undefined };
    const addresses = yield* remoteAddresses({
      remote,
      repository,
      cwd: pushDirectory,
      hostEnv: gitEnv,
    });
    const inspected = yield* inspectAddresses(addresses.push, {
      cwd: pushDirectory,
      env: gitEnv,
      platform,
    });
    if (!inspected.safe) {
      const where = head === branch ? remote : `${head} on ${remote}`;
      return refused(
        `T3 Code did not push ${branch} to ${where}, so it refused this push. ${remote} is a repository on the host whose Git config could run a project's files. Ask the user to push from the app, which shows why.`,
      );
    }
    const there = pushRepository(remote, addresses);
    const old = yield* commitThere({
      head,
      name: there.name,
      cwd: pushDirectory,
      env: networkEnv(inspection, repository, there.config),
    });
    // Rewriting a branch may drop only what the VM has fetched. A guest that lies about it gets
    // what it would by fetching first.
    const mayRewrite = old === null || (old !== undefined && (yield* git.guestHasCommit(old)));
    return {
      ...common,
      T3_PUSH_REMOTE: remote,
      T3_PUSH_HEAD: head,
      T3_PUSH_MIRROR: targetMirrorRef(config, target),
      T3_PUSH_TRACKING: trackingRef(target),
      T3_PUSH_DIR: pushDirectory,
      // Without a value the remote must not have the branch. Without a lease Git never rewrites.
      T3_PUSH_LEASE: mayRewrite ? `${HEADS}${head}:${old ?? ""}` : "",
      ...(inspected.receivePack === undefined
        ? {}
        : { T3_PUSH_RECEIVE_PACK: inspected.receivePack }),
    };
  });

  const serve = Effect.fn("VmProxy.gitRoute.serve")(function* ({
    vmId,
    threadId,
    request,
    response,
    target,
    deny,
  }: RouteRequest) {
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
    // Git sends pushes plain, and T3 Code reads them before Git does.
    const push = !endpoint.push
      ? undefined
      : encoding === undefined
        ? yield* readPush(request)
        : ("malformed" as const);
    if (push === "malformed") {
      return yield* answerText(response, 400, "T3 Code could not read this push.\n");
    }
    const config = yield* readConfig(repository, baseEnv, hostEnv);
    if (projectRemote(config).kind === "several") {
      return yield* answerText(response, 403, `${SEVERAL_REMOTES}\n`);
    }
    const readServed = servedRefs({
      vmId,
      branch: git.branch,
      repository,
      config,
      env: baseEnv,
      inspection,
    });
    const askedAt = yield* Clock.currentTimeMillis;
    const fetches = endpoint.query === "service=git-upload-pack";
    if (fetches) yield* refreshServed(repository, git, config);
    const served = yield* fetches
      ? servedWithBranch(vmId, readServed, askedAt, repository, git, config)
      : readServed;
    const env: Record<string, string> = {
      ...baseEnv,
      GIT_PROJECT_ROOT: yield* writeServed(repository, baseEnv, served),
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
    if (push === undefined) {
      return yield* runBackend({
        request,
        response,
        advertisesPush: endpoint.query === "service=git-receive-pack",
        env: { ...env, ...configEnv(SERVED_CONFIG) },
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
    yield* runBackend({
      request,
      response,
      advertisesPush: false,
      env: {
        ...env,
        ...(yield* pushEnv({
          vmId,
          git,
          push,
          repository,
          config,
          served,
          env: baseEnv,
          inspection,
        })),
        PYTHONSAFEPATH: "1",
        ...configEnv([
          ...SERVED_CONFIG,
          ...hostGitConfig(inspection, ["pre-receive", "update"]),
          ...configHooksOff,
          ["core.hooksPath", hooks],
        ]),
        T3_HOST_ENV_FILE: path.join(hooks, HOST_ENV_FILE),
      },
    });
    // Pushed or refused as out of date, what the guest fetches next must be the remote's now.
    for (const [key, state] of refreshes) {
      if (!key.startsWith(`${repository}\0`)) continue;
      state.stale = true;
      state.endedAt = -Infinity;
    }
  });

  const route: Route = (input) =>
    serve(input).pipe(
      Effect.scoped,
      Effect.catch(() =>
        answerText(input.response, 500, "T3 Code could not serve this git request.\n"),
      ),
    );

  const servedOf = Effect.fnUntraced(function* (
    vmId: VmId,
    git: VmGitRepository,
    repository: string,
  ) {
    const inspection = yield* inspectPlainGit(git.workspaceRoot, hostEnv);
    const env = plainGitEnv(hostEnv, inspection);
    const config = yield* readConfig(repository, env, hostEnv);
    const served = yield* servedRefs({
      vmId,
      branch: git.branch,
      repository,
      config,
      env,
      inspection,
    });
    return { env, config, served };
  });

  return {
    route,
    /** Brings what a new VM is made from up to date, as its guest's own fetch would later. */
    refresh: Effect.fn("VmProxy.gitRoute.refreshForVm")(function* (
      vmId: VmId,
      git: VmGitRepository,
      repository: string,
    ) {
      addHostGitProject(git.workspaceRoot);
      const askedAt = yield* Clock.currentTimeMillis;
      const env = plainGitEnv(hostEnv, yield* inspectPlainGit(git.workspaceRoot, hostEnv));
      const config = yield* readConfig(repository, env, hostEnv);
      yield* refreshServed(repository, git, config);
      yield* servedWithBranch(
        vmId,
        servedOf(vmId, git, repository).pipe(Effect.map(({ served }) => served)),
        askedAt,
        repository,
        git,
        config,
      );
    }),
    /** Fetches the branches of a project's remote, for a list of them. */
    refreshBranches: Effect.fn("VmProxy.gitRoute.refreshBranches")(function* (
      workspaceRoot: string,
      repository: string,
    ) {
      addHostGitProject(workspaceRoot);
      const env = plainGitEnv(hostEnv, yield* inspectPlainGit(workspaceRoot, hostEnv));
      const config = yield* readConfig(repository, env, hostEnv);
      const project = projectRemote(config);
      if (project.kind !== "remote") return;
      const pushes = defaultPushRemote(config, project.remote);
      yield* Effect.all(
        [
          refresh(
            repository,
            workspaceRoot,
            project.remote,
            "*",
            false,
            undefined,
            remoteHeadRefs(config, project.remote),
            true,
          ),
          ...(pushesElsewhere(config, pushes)
            ? [refresh(repository, workspaceRoot, pushes, "*", true, undefined)]
            : []),
        ],
        { concurrency: "unbounded", discard: true },
      );
    }),
    /** What the route serves the thread, as a repository on disk; undefined without a branch. */
    serveOnDisk: Effect.fn("VmProxy.gitRoute.serveOnDisk")(function* (
      vmId: VmId,
      git: VmGitRepository,
      repository: string,
    ): Effect.fn.Return<ServedRepository | undefined, PlatformError.PlatformError, Scope.Scope> {
      const { env, config, served } = yield* servedOf(vmId, git, repository);
      const [first] = served.branches.values();
      const commit = served.branches.get(served.defaultBranch ?? "") ?? first;
      return commit === undefined
        ? undefined
        : {
            // For what threads share, which must hold nothing of the user's folder.
            directory: yield* writeServed(repository, env, {
              ...served,
              uncommitted: undefined,
              files: new Map(),
            }),
            commit,
            partial: isPartialClone(config),
          };
    }),
    setupCommits: Effect.fn("VmProxy.gitRoute.setupCommits")(function* (
      vmId: VmId,
      git: VmGitRepository,
      repository: string,
    ): Effect.fn.Return<VmSetupCommits> {
      const { served } = yield* servedOf(vmId, git, repository);
      return { start: served.start, defaultBranch: served.defaultCommit };
    }),
  };
});
