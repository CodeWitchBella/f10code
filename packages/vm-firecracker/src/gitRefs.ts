/**
 * What the git route and the server's launches must agree on: which host refs belong to a VM
 * thread, which branches a guest is served, and where its pushes go.
 */
import type { VmId } from "@t3tools/contracts/vm";
import * as Base64Url from "effect/encoding/Base64Url";
import { shortHash } from "./VmRuntime.ts";

/** Holds the refs of all VMs. */
export const VM_THREAD_REFS = "refs/t3/vm";

/** Every ref the host keeps for the threads of a VM: gone with the last of them, kept by Delete VM. */
export const vmThreadRefPrefix = (vmId: VmId) => `${VM_THREAD_REFS}/${Base64Url.encode(vmId)}/`;

// A name is one path component here, so "fix" and "fix/a" of different times don't clash.
const named = (prefix: string, branch: string) => `${prefix}${encodeURIComponent(branch)}`;

/** The branches that refs under a prefix are named after, for prefixes `named` was given. */
export const namedBranches = (commits: GitRefs["commits"], prefix: string) =>
  new Map(
    Array.from(branchesUnder(commits, prefix), ([name, commit]) => [
      decodeURIComponent(name),
      commit,
    ]),
  );

/** Where a branch that no remote has yet starts. */
export const vmStartRef = (vmId: VmId, branch: string) =>
  named(`${vmThreadRefPrefix(vmId)}start/`, branch);

/**
 * What the user chose to bring from the project folder: its commit, and a commit on that one with the
 * uncommitted files. The remote may have neither, so only this VM may get them.
 */
export const vmFolderCommitRef = (vmId: VmId) => `${vmThreadRefPrefix(vmId)}folder/commit`;
export const vmFolderChangesRef = (vmId: VmId) => `${vmThreadRefPrefix(vmId)}folder/changes`;

/** The folder's changes, for the branch that starts with them uncommitted. */
export const vmUncommittedRef = (vmId: VmId, branch: string) =>
  named(vmUncommittedPrefix(vmId), branch);

export const vmUncommittedPrefix = (vmId: VmId) => `${vmThreadRefPrefix(vmId)}uncommitted/`;

/** Holds what `git push -o local-only` saved of a VM's branches. */
export const vmLocalOnlyPrefix = (vmId: VmId) => `${vmThreadRefPrefix(vmId)}local-only/`;

export const vmLocalOnlyRef = (vmId: VmId, branch: string) =>
  named(vmLocalOnlyPrefix(vmId), branch);

/** What a push of the branch last put on its remote, for when the remote loses it. */
export const vmPushedRef = (vmId: VmId, branch: string) =>
  named(`${vmThreadRefPrefix(vmId)}pushed/`, branch);

/** The local-only save a later push went past without containing it. */
export const vmPassedSaveRef = (vmId: VmId, branch: string) =>
  named(`${vmThreadRefPrefix(vmId)}passed-save/`, branch);

/** Where a guest finds the files that threads of other VMs sent to its own, by the sender's branch. */
export const VM_FILES_REFS = "refs/t3/files";

export const vmFilesPrefix = (vmId: VmId) => `${vmThreadRefPrefix(vmId)}files/`;

/** The files a VM was sent last from a branch: that branch's commit, or one on it with the uncommitted ones. */
export const vmFilesRef = (vmId: VmId, branch: string) => named(vmFilesPrefix(vmId), branch);

const REMOTE_HEADS = "refs/t3/remote-head";

/**
 * What a remote's HEAD named at its last fetch, by the address `withAddresses` resolved, so one
 * remote's answer is never taken for another's. The address can hold a token that changes.
 */
export const remoteHeadRefs = (config: GitConfig, remote: string) => {
  const address = config.get(`remote.${remote}.url`)?.replace(/^(https?:\/\/)[^/@]*@/iu, "$1");
  if (address === undefined) return undefined;
  const prefix = `${REMOTE_HEADS}/${shortHash(address)}/`;
  return {
    commit: `${prefix}HEAD`,
    /** A symbolic ref to the mirror's branch that HEAD names: the remote's default branch. */
    branch: `${prefix}default-branch`,
  };
};

export type RemoteHeadRefs = NonNullable<ReturnType<typeof remoteHeadRefs>>;

/** Holds the heads of prepared pull requests, by the branch a VM gets. */
const PULL_REQUEST_HEADS = "refs/t3/pull-request/";

/** Where a pull request's branch starts while no remote has it. */
export const pullRequestHeadRef = (branch: string) => named(PULL_REQUEST_HEADS, branch);

/** The branch names in the start refs of all threads, which no new branch may take. */
export const vmStartBranches = (refNames: ReadonlyArray<string>) =>
  refNames.flatMap((ref) => {
    const name = /^refs\/t3\/vm\/[^/]+\/start\/(.+)$/u.exec(ref)?.[1];
    return name === undefined ? [] : [decodeURIComponent(name)];
  });

/** `branch.<name>.<key>`: `<remote> refs/heads/<head>`, or why the branch is pushed nowhere. */
export const PUSH_TARGET_KEY = "t3-push-target";
/** `branch.<name>.<key>`: marks a branch as a pull request's, with its URL. */
export const PULL_REQUEST_KEY = "t3-pull-request";
/** `remote.<name>.<key>`: marks a remote T3 Code added, which is never the project's own. */
export const ADDED_REMOTE_KEY = "t3-added";

const HEADS = "refs/heads/";

/** Arguments of a Git that prints the config `parseGitConfig` reads. */
export const GIT_CONFIG_ARGS = [
  "config",
  "-z",
  "--get-regexp",
  `^(remote\\.pushdefault|remote\\..*\\.(url|pushurl|promisor|${ADDED_REMOTE_KEY})|branch\\..*\\.(pushremote|${PUSH_TARGET_KEY}|${PULL_REQUEST_KEY}))$`,
];

export type GitConfig = ReadonlyMap<string, string>;

/** The last of several values wins, as for Git. */
export const parseGitConfig = (stdout: string): GitConfig =>
  new Map(
    stdout.split("\0").map((entry) => {
      const end = entry.indexOf("\n");
      return end < 0 ? [entry, ""] : [entry.slice(0, end), entry.slice(end + 1)];
    }),
  );

export const hasRemote = (config: GitConfig, remote: string) => config.has(`remote.${remote}.url`);

/** Whether the repository may lack files that Git gets only when needed (`git clone --filter`). */
export const isPartialClone = (config: GitConfig) =>
  Array.from(config).some(
    ([key, value]) => /^remote\..+\.promisor$/u.test(key) && value !== "false",
  );

export type ProjectRemote =
  | { readonly kind: "none" }
  | { readonly kind: "remote"; readonly remote: string }
  /** Several, and none is called `origin`: which one is the project's is anyone's guess. */
  | { readonly kind: "several" };

/** The remote whose branches a project's VMs work on. */
export const projectRemote = (config: GitConfig): ProjectRemote => {
  const remotes = new Set(
    Array.from(config.keys()).flatMap(
      (key) => /^remote\.(.+)\.(?:url|pushurl)$/u.exec(key)?.[1] ?? [],
    ),
  );
  if (remotes.has("origin")) return { kind: "remote", remote: "origin" };
  const own = Array.from(remotes).filter(
    (name) => !config.has(`remote.${name}.${ADDED_REMOTE_KEY}`),
  );
  const [remote, ...others] = own.length === 0 ? Array.from(remotes) : own;
  if (remote === undefined) return { kind: "none" };
  return others.length === 0 ? { kind: "remote", remote } : { kind: "several" };
};

export const SEVERAL_REMOTES =
  "The project has several Git remotes and none is called origin, so T3 Code can't tell which one its VMs should use. Name one of them origin.";

/**
 * T3 Code's own copy of a remote's branches. Only this is pruned: `refs/remotes` is the user's, who
 * may keep more there than branches.
 */
export const mirrorPrefix = (remote: string) => `refs/t3/mirror/${encodeURIComponent(remote)}/`;

/** The same of the repository pushes go to, where that isn't the one the project's branches are from. */
export const pushMirrorPrefix = (remote: string) =>
  `refs/t3/push-mirror/${encodeURIComponent(remote)}/`;

const trackingPrefix = (remote: string) => `refs/remotes/${remote}/`;

/** The mirror's branches, or before its first fetch what the user's own fetches left. */
export const mirroredBranches = (commits: GitRefs["commits"], remote: string) => {
  const branches = branchesUnder(commits, mirrorPrefix(remote));
  return branches.size > 0 ? branches : branchesUnder(commits, trackingPrefix(remote));
};

/** Arguments of a Git that prints the refs `parseGitRefs` reads. */
export const gitRefsArgs = (...threadRefs: ReadonlyArray<string>) => [
  "for-each-ref",
  "--format=%(refname)%00%(objectname)%00%(symref)",
  "refs/heads",
  "refs/remotes",
  "refs/t3/mirror",
  "refs/t3/push-mirror",
  REMOTE_HEADS,
  PULL_REQUEST_HEADS.slice(0, -1),
  ...threadRefs.map((prefix) => prefix.replace(/\/$/u, "")),
];

export interface GitRefs {
  readonly commits: ReadonlyMap<string, string>;
  /** Symbolic refs, which are not in `commits`, and what they name. */
  readonly symrefs: ReadonlyMap<string, string>;
}

export const parseGitRefs = (stdout: string): GitRefs => {
  const commits = new Map<string, string>();
  const symrefs = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [ref = "", commit, symref] = line.split("\0");
    // A name that isn't UTF-8 can't be written back.
    if (!commit || ref.includes("\ufffd")) continue;
    if (symref) symrefs.set(ref, symref);
    else commits.set(ref, commit);
  }
  return { commits, symrefs };
};

export type BranchTarget =
  /** The project's own branch: the project has no remote. */
  | { readonly kind: "local" }
  | {
      readonly kind: "remote";
      readonly remote: string;
      readonly head: string;
      /** As recorded for a pull request's branch. */
      readonly recorded: boolean;
    }
  | {
      readonly kind: "refused";
      readonly reason: "default-branch" | "no-record" | "remote-gone" | "several-remotes";
    };

/** Where pushes of a branch go: the only place that chooses the remote. */
export const branchTarget = (config: GitConfig, branch: string): BranchTarget => {
  // A pull request's branch goes only to the head T3 Code recorded when it prepared the branch. Its
  // upstream says nothing: a new branch's can be origin/main.
  const recorded = config.get(`branch.${branch}.${PUSH_TARGET_KEY}`);
  const [, remote, head] = /^(\S+) refs\/heads\/(.+)$/u.exec(recorded ?? "") ?? [];
  if (remote !== undefined && head !== undefined) {
    return hasRemote(config, remote)
      ? { kind: "remote", remote, head, recorded: true }
      : { kind: "refused", reason: "remote-gone" };
  }
  if (recorded === "default-branch") return { kind: "refused", reason: recorded };
  if (
    recorded ||
    config.has(`branch.${branch}.${PULL_REQUEST_KEY}`) ||
    // The names T3 Code gives branches it prepares for pull requests.
    /^t3code[/-]pr-\d/u.test(branch)
  ) {
    return { kind: "refused", reason: "no-record" };
  }
  const project = projectRemote(config);
  if (project.kind === "none") return { kind: "local" };
  if (project.kind === "several") return { kind: "refused", reason: "several-remotes" };
  // Otherwise the remote a plain git push of the branch on the host would use.
  const chosen = config.get(`branch.${branch}.pushremote`);
  return {
    kind: "remote",
    remote:
      chosen === undefined
        ? defaultPushRemote(config, project.remote)
        : hasRemote(config, chosen)
          ? chosen
          : project.remote,
    head: branch,
    recorded: false,
  };
};

type RemoteTarget = Extract<BranchTarget, { readonly kind: "remote" }>;

/** The addresses of a remote as Git resolves them: with all of the user's own config. */
export interface RemoteAddresses {
  readonly fetch: string | undefined;
  readonly push: ReadonlyArray<string>;
}

/**
 * The config with the project's remote's resolved address, and with `pushurl` exactly when pushes go
 * elsewhere, which the user's own config can bring about too (`pushInsteadOf`).
 */
export const withAddresses = (
  config: GitConfig,
  remote: string,
  { fetch, push: [push] }: RemoteAddresses,
): GitConfig => {
  const resolved = new Map(config);
  if (fetch !== undefined && hasRemote(config, remote)) resolved.set(`remote.${remote}.url`, fetch);
  if (push === undefined) return resolved;
  const key = `remote.${remote}.pushurl`;
  if (push === fetch) resolved.delete(key);
  else resolved.set(key, push);
  return resolved;
};

/** Whether pushes to a remote go elsewhere than its branches come from, by `withAddresses`. */
export const pushesElsewhere = (config: GitConfig, remote: string) => {
  const project = projectRemote(config);
  return (
    project.kind !== "remote" || project.remote !== remote || config.has(`remote.${remote}.pushurl`)
  );
};

const targetMirrorPrefix = (config: GitConfig, remote: string) =>
  pushesElsewhere(config, remote) ? pushMirrorPrefix(remote) : mirrorPrefix(remote);

/** The mirror's ref of what a push updates. */
export const targetMirrorRef = (config: GitConfig, { remote, head }: RemoteTarget) =>
  `${targetMirrorPrefix(config, remote)}${head}`;

/** The user's remote-tracking ref that a `git push` there would update too. */
export const trackingRef = ({ remote, head }: RemoteTarget) => `${trackingPrefix(remote)}${head}`;

/** Where branches without a setting of their own are pushed: a VM gets all branches there. */
export const defaultPushRemote = (config: GitConfig, projectRemoteName: string) => {
  const chosen = config.get("remote.pushdefault");
  return chosen !== undefined && hasRemote(config, chosen) ? chosen : projectRemoteName;
};

export const branchesUnder = (commits: GitRefs["commits"], prefix: string) =>
  new Map(
    Array.from(commits).flatMap(([ref, commit]) => {
      const name = ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
      return name === "" || name === "HEAD" ? [] : [[name, commit] as const];
    }),
  );

const foldersOf = (name: string) =>
  name
    .split("/")
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join("/"));

/** Whether Git can't hold both, since a branch `a` rules out `a/b`. */
export const branchesClash = (left: string, right: string) =>
  left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

/**
 * Of branches that clash, the first. One repository never has such a pair, but a guest gets those of
 * several, and its Git fails the whole fetch over one.
 */
const withoutClashes = (branches: ReadonlyMap<string, string>) => {
  const kept = new Map<string, string>();
  const folders = new Set<string>();
  for (const [name, commit] of branches) {
    const above = foldersOf(name);
    if (folders.has(name) || above.some((folder) => kept.has(folder))) continue;
    kept.set(name, commit);
    for (const folder of above) folders.add(folder);
  }
  return kept;
};

/** The branches a guest gets: never the user's own when the project has a remote. */
export const servedBranches = (
  config: GitConfig,
  commits: GitRefs["commits"],
  /** The thread's branch, and what its last push of it left. */
  thread: { readonly branch: string; readonly pushed?: string | undefined } | undefined,
): {
  readonly branches: ReadonlyMap<string, string>;
  /** The commit of the thread's branch, which it has even where another's name rules it out. */
  readonly own: string | undefined;
} => {
  const project = projectRemote(config);
  if (project.kind === "none") {
    const branches = branchesUnder(commits, HEADS);
    return { branches, own: thread && branches.get(thread.branch) };
  }
  if (project.kind === "several") return { branches: new Map(), own: thread?.pushed };
  const branches = new Map(mirroredBranches(commits, project.remote));
  // Pushed to another repository, a branch is that one's; one the project's remote has too stays
  // the project's.
  const pushRemote = defaultPushRemote(config, project.remote);
  for (const [name, commit] of branchesUnder(commits, pushMirrorPrefix(pushRemote))) {
    if (!branches.has(name)) branches.set(name, commit);
  }
  for (const key of config.keys()) {
    const name = /^branch\.(.+)\.(?:pushremote|t3-push-target)$/u.exec(key)?.[1];
    if (name === undefined) continue;
    const target = branchTarget(config, name);
    if (target.kind !== "remote" || (!target.recorded && branches.has(name))) continue;
    const commit = commits.get(targetMirrorRef(config, target));
    if (commit !== undefined) branches.set(name, commit);
  }
  for (const [name, commit] of namedBranches(commits, PULL_REQUEST_HEADS)) {
    if (!branches.has(name)) branches.set(name, commit);
  }
  if (thread === undefined) return { branches: withoutClashes(branches), own: undefined };
  const { branch, pushed } = thread;
  const target = branchTarget(config, branch);
  if (pushed !== undefined) {
    // The branch is where the thread pushed it, or that push once it is gone there, but never
    // another of its name, nor the pull request's head the thread began with.
    const there =
      target.kind === "remote" ? commits.get(targetMirrorRef(config, target)) : undefined;
    branches.delete(branch);
    branches.set(branch, there ?? pushed);
  }
  const own = branches.get(branch);
  // Where its pushes can land, the thread's branch goes before any other repository's.
  if (
    target.kind === "remote" &&
    !Array.from(branchesUnder(commits, targetMirrorPrefix(config, target.remote)).keys()).some(
      (name) => branchesClash(name, target.head),
    )
  ) {
    for (const name of branches.keys()) if (branchesClash(name, branch)) branches.delete(name);
  }
  return { branches: withoutClashes(branches), own };
};

/**
 * The likely name of the remote's default branch. Only good for a first checkout: the user's
 * `origin/HEAD` can be stale, and anyone may push a `main`. `remoteDefaultBranch` has what the remote
 * said.
 */
export const guessDefaultBranch = ({ commits, symrefs }: GitRefs, remote: string) => {
  const prefix = trackingPrefix(remote);
  const head = symrefs.get(`${prefix}HEAD`);
  if (head?.startsWith(prefix)) return head.slice(prefix.length);
  // `git remote add` and a fetch leave no origin/HEAD.
  const branches = mirroredBranches(commits, remote);
  return ["main", "master"].find((name) => branches.has(name));
};

/** The remote's default branch, as the remote itself last said; undefined until it was asked. */
export const remoteDefaultBranch = (
  config: GitConfig,
  { symrefs }: Pick<GitRefs, "symrefs">,
  remote: string,
) => {
  const prefix = mirrorPrefix(remote);
  const target = symrefs.get(remoteHeadRefs(config, remote)?.branch ?? "");
  return target?.startsWith(prefix) ? target.slice(prefix.length) : undefined;
};

/** Arguments of a Git that asks a remote for its default branch, for `parseRemoteHead`. */
export const remoteHeadArgs = (remote: string) => [
  "ls-remote",
  "--quiet",
  "--symref",
  "--",
  remote,
  "HEAD",
];

/** The branch a remote's HEAD names; null when it has no HEAD, undefined when it doesn't say which. */
export const parseRemoteHead = (stdout: string) => {
  const lines = stdout.split("\n").filter((line) => line.endsWith("\tHEAD"));
  if (lines.length === 0) return null;
  return lines.flatMap((line) => /^ref: refs\/heads\/(.+)\tHEAD$/u.exec(line)?.[1] ?? [])[0];
};

const PUSH_REMOTE = "t3-push";

/** The remote that names the repository a remote's pushes go to, and the config that defines it. */
export const pushRepository = (
  remote: string,
  addresses: RemoteAddresses,
): { readonly name: string; readonly config: ReadonlyArray<readonly [string, string]> } => {
  const [push] = addresses.push;
  return push === undefined || push === addresses.fetch
    ? { name: remote, config: [] }
    : // By config, since a command line shows a token in the address to everyone on the computer.
      { name: PUSH_REMOTE, config: [[`remote.${PUSH_REMOTE}.url`, push]] };
};

// The host's own fetch and push run unattended: a prompt would hang them until the timeout.
export const NON_INTERACTIVE_GIT_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};
