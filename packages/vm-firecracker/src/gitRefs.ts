/**
 * What the git route and the server's launches must agree on: which host refs belong to a VM
 * thread, which branches a guest is served, and where its pushes go.
 */
import type { ThreadId } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";

/** Holds the refs of all threads. */
export const VM_THREAD_REFS = "refs/t3/vm";

/** Every ref the host keeps for a thread: gone with the thread, kept when only its VM is deleted. */
export const vmThreadRefPrefix = (threadId: ThreadId) =>
  `${VM_THREAD_REFS}/${Base64Url.encode(threadId)}/`;

/** Where a branch that isn't on `origin` yet starts. */
export const vmStartRef = (threadId: ThreadId, branch: string) =>
  `${vmThreadRefPrefix(threadId)}start/${branch}`;

/** What `git push -o local-only` saved of a branch. */
export const vmLocalOnlyRef = (threadId: ThreadId, branch: string) =>
  `${vmThreadRefPrefix(threadId)}local-only/${branch}`;

/** The branch names in the start refs of all threads, which no new branch may take. */
export const vmStartBranches = (refNames: ReadonlyArray<string>) =>
  refNames.flatMap((ref) => /^refs\/t3\/vm\/[^/]+\/start\/(.+)$/u.exec(ref)?.[1] ?? []);

/** `branch.<name>.<key>`: `<remote> refs/heads/<head>`, or why the branch is pushed nowhere. */
export const PUSH_TARGET_KEY = "t3-push-target";
/** `branch.<name>.<key>`: marks a branch as a pull request's, with its URL. */
export const PULL_REQUEST_KEY = "t3-pull-request";

/** `branch.<name>.<key>`: the commit it was prepared at, for a head that no remote has any more. */
export const PULL_REQUEST_HEAD_KEY = "t3-pull-request-head";

const HEADS = "refs/heads/";
const ORIGIN = "refs/remotes/origin/";

/** Arguments of a Git that prints the config `parseGitConfig` reads. */
export const GIT_CONFIG_ARGS = [
  "config",
  "-z",
  "--get-regexp",
  `^(remote\\.pushdefault|remote\\..*\\.url|branch\\..*\\.(pushremote|${PUSH_TARGET_KEY}|${PULL_REQUEST_KEY}|${PULL_REQUEST_HEAD_KEY}))$`,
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

/** Arguments of a Git that prints the refs `parseGitRefs` reads. */
export const gitRefsArgs = (...threadRefs: ReadonlyArray<string>) => [
  "for-each-ref",
  "--format=%(refname)%00%(objectname)%00%(symref)",
  "refs/heads",
  "refs/remotes",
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
  /** The project's own branch: the project has no `origin`. */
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
      readonly reason: "default-branch" | "no-record" | "remote-gone";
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
  if (!hasRemote(config, "origin")) return { kind: "local" };
  // Otherwise the remote a plain git push of the branch on the host would use.
  const chosen = config.get(`branch.${branch}.pushremote`) ?? config.get("remote.pushdefault");
  return {
    kind: "remote",
    remote: chosen !== undefined && hasRemote(config, chosen) ? chosen : "origin",
    head: branch,
    recorded: false,
  };
};

export const trackingRef = ({ remote, head }: { readonly remote: string; readonly head: string }) =>
  `refs/remotes/${remote}/${head}`;

export const branchesUnder = (commits: GitRefs["commits"], prefix: string) =>
  new Map(
    Array.from(commits).flatMap(([ref, commit]) => {
      const name = ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
      return name === "" || name === "HEAD" ? [] : [[name, commit] as const];
    }),
  );

/** The branches a guest gets: never the user's own when the project has an `origin`. */
export const servedBranches = (
  config: GitConfig,
  commits: GitRefs["commits"],
): ReadonlyMap<string, string> => {
  const mirrored = hasRemote(config, "origin");
  const branches = branchesUnder(commits, mirrored ? ORIGIN : HEADS);
  // Pushed to another remote, a branch is that remote's; one `origin` has too stays `origin`'s.
  const pushDefault = config.get("remote.pushdefault");
  if (mirrored && pushDefault !== undefined && hasRemote(config, pushDefault)) {
    for (const [name, commit] of branchesUnder(commits, `refs/remotes/${pushDefault}/`)) {
      if (!branches.has(name)) branches.set(name, commit);
    }
  }
  for (const key of config.keys()) {
    const name = /^branch\.(.+)\.(?:pushremote|t3-push-target)$/u.exec(key)?.[1];
    if (name === undefined) continue;
    const target = branchTarget(config, name);
    if (target.kind !== "remote" || (!target.recorded && branches.has(name))) continue;
    const commit = commits.get(trackingRef(target));
    if (commit !== undefined) branches.set(name, commit);
  }
  for (const [key, commit] of config) {
    const name = /^branch\.(.+)\.t3-pull-request-head$/u.exec(key)?.[1];
    if (name === undefined || branches.has(name) || !/^[0-9a-f]{40,64}$/u.test(commit)) continue;
    branches.set(name, commit);
  }
  return branches;
};

/** `origin`'s default branch, by its remote-tracking refs. */
export const originDefaultBranch = ({ commits, symrefs }: GitRefs) => {
  const head = symrefs.get(`${ORIGIN}HEAD`);
  if (head?.startsWith(ORIGIN)) return head.slice(ORIGIN.length);
  // `git remote add` and a fetch leave no origin/HEAD.
  return ["main", "master"].find((name) => commits.has(ORIGIN + name));
};
