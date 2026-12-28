/**
 * Where a VM thread's branch comes from. The guest gets a project's branches from its remote, or
 * from its repository without one, and a new branch exists only in the guest until it pushes it.
 * So the host keeps just where it starts, in a ref of the thread (`refs/t3/vm/...`), and never
 * makes a branch in the user's repository.
 */
import {
  GitCommandError,
  type OrchestrationV2LaunchLocalChanges,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsRef,
  type VcsVmLocalChangesResult,
  VmId,
} from "@t3tools/contracts";
import {
  branchesUnder,
  branchTarget,
  defaultPushRemote,
  GIT_CONFIG_ARGS,
  type GitConfig,
  gitRefsArgs,
  type GitRefs,
  mirrorPrefix,
  NON_INTERACTIVE_GIT_ENV,
  parseGitConfig,
  parseGitRefs,
  parseRemoteHead,
  type ProjectRemote,
  projectRemote,
  pullRequestHeadRef,
  pushesElsewhere,
  pushMirrorPrefix,
  pushRepository,
  remoteDefaultBranch,
  remoteHeadArgs,
  servedBranches,
  SEVERAL_REMOTES,
  VM_THREAD_REFS,
  vmFolderChangesRef,
  vmFolderCommitRef,
  vmPushedRef,
  vmStartBranches,
  vmStartRef,
  vmThreadRefPrefix,
  vmUncommittedPrefix,
  vmUncommittedRef,
  withAddresses,
} from "@t3tools/vm-firecracker/git-refs";
import { gitConfigEntriesEnv } from "@t3tools/shared/hostGit";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Base64Url from "effect/encoding/Base64Url";

import * as ServerConfig from "../config.ts";
import { availableBranchName, branchNameFromHeadRef } from "../vcs/gitRefs.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { filterBranchesForListQuery, paginateBranches } from "../vcs/GitVcsDriverCore.ts";
import { makeLocalChanges, problemOf, VmLocalChangesError } from "./VmLocalChanges.ts";

const HEADS = "refs/heads/";
const MAX_REFS_BYTES = 64 * 1024 * 1024;
// A launch waits for it, so an unreachable remote must not hold it long.
const ASK_TIMEOUT_MS = 10_000;
// The remote and the VM get the commits as they are, not what `git replace` shows for them.
const AS_STORED = { GIT_NO_REPLACE_OBJECTS: "1" };
const UnclaimedFolder = Schema.fromJsonString(
  Schema.Struct({ vmId: VmId, cwd: Schema.String, stateDir: Schema.String }),
);
const encodeUnclaimedFolder = Schema.encodeEffect(UnclaimedFolder);
const decodeUnclaimedFolder = Schema.decodeEffect(UnclaimedFolder);
/** A Git LFS pointer in what `git cat-file --batch` prints. */
const LFS_POINTERS = /^([0-9a-f]+) blob\nversion https:\/\/git-lfs\.github\.com\/spec\/v1\n/gmu;
// Git LFS takes nothing bigger for a pointer.
const MAX_LFS_POINTER_BYTES = 1024;
const BLOBS_AT_ONCE = 10_000;

export class VmBranchStartError extends Schema.TaggedError<VmBranchStartError>()(
  "VmBranchStartError",
  {
    startPoint: Schema.String,
    reason: Schema.Literals([
      "not-on-remote",
      "not-found",
      "branch-exists",
      "several-remotes",
      "parent-not-on-remote",
      "not-provided",
    ]),
    branch: Schema.String,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-on-remote":
        return `A VM thread starts from what is on the project's Git remote, and "${this.startPoint}" isn't there yet. Push it first, or start from a branch that is on the remote.`;
      case "several-remotes":
        return SEVERAL_REMOTES;
      case "not-found":
        return `The project's repository has no "${this.startPoint}" to start a VM thread from. Start from another branch.`;
      case "parent-not-on-remote":
        return `"${this.startPoint}" starts from commits of the user's that no remote has, which only this VM may have. Push "${this.startPoint}" first, then start the task in a new VM again. Or start it in this VM.`;
      case "branch-exists":
        return `There is already a branch "${this.branch}", or one whose name rules it out. Choose another name for the new branch.`;
      case "not-provided":
        return "This server runs no VM threads.";
    }
  }
}

/**
 * Brings the mirror of a project's remote up to date, as a VM's own fetch would. A failure or a
 * slow remote leaves the last fetch.
 */
export class VmMirrorFetch extends Context.Reference<(cwd: string) => Effect.Effect<void>>(
  "t3/vm/VmMirrorFetch",
  { defaultValue: () => () => Effect.void },
) {}

export interface VmBranchServed {
  /** With a remote, a branch only in the project's repository doesn't count. */
  readonly remote: ProjectRemote["kind"];
  readonly served: boolean;
  /** False when a remote it could be on didn't answer, so `served` is by what was fetched. */
  readonly asked: boolean;
}

export interface VmDefaultBranch {
  /** The remote it is on; null when the project has none. */
  readonly remote: string | null;
  readonly branch: string;
}

/** What a pull request of a thread's branch is between, by Git's config and the git route's record. */
export type VmPullRequestEnds =
  | { readonly kind: "none" | "several" }
  | {
      readonly kind: "remote";
      /** Where the project's branches come from. */
      readonly address: string;
      /** Where the branch's pushes go. */
      readonly head:
        | {
            readonly kind: "branch";
            readonly remote: string;
            readonly address: string;
            readonly branch: string;
            /** Whether this VM ever pushed it, as the git route noted. */
            readonly pushed: boolean;
          }
        | { readonly kind: "refused" };
    };

export class VmBranches extends Context.Reference<{
  /** Whether a VM would get this branch, by asking the remote, or offline by what was fetched. */
  readonly find: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<VmBranchServed, GitCommandError>;
  /** Lists what a VM thread can start from or work on, from what was fetched last. */
  readonly list: (input: VcsListRefsInput) => Effect.Effect<VcsListRefsResult, GitCommandError>;
  /**
   * The branch new work starts from: the remote's default as the remote says it, offline as it last
   * did, or the checked-out one without a remote. Null when nobody can tell.
   */
  readonly defaultBranch: (cwd: string) => Effect.Effect<VmDefaultBranch | null, GitCommandError>;
  /** The commit of a branch a VM gets from elsewhere than the project's remote, such as a fork. */
  readonly fetchedElsewhere: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<string | null, GitCommandError>;
  /** The newest commit fetched of a remote's branch, for when the remote can't be reached. */
  readonly lastFetched: (input: {
    readonly cwd: string;
    readonly remote: string;
    readonly branch: string;
  }) => Effect.Effect<string | null, GitCommandError>;
  /**
   * Records where a VM's new branch starts and answers with its name, which differs from the
   * asked one only when `anyName` and that was taken. A VM's own names are free, so that a retried
   * launch gets the same one, except those in `taken`.
   */
  readonly start: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
    readonly branch: string;
    readonly startPoint: string;
    readonly anyName: boolean;
    /**
     * For the branch of the thread that a VM is made for: what `captureFolder` recorded, if it did,
     * goes before `startPoint`, and the folder's files come with it.
     */
    readonly fromFolder?: boolean;
    readonly taken?: ReadonlyArray<string>;
  }) => Effect.Effect<{ readonly branch: string }, GitCommandError | VmBranchStartError>;
  /**
   * `start` for a branch in a new VM, from where `from`'s branch would start in one: as last pushed,
   * or from its own start before its first push.
   */
  readonly startFromVm: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
    readonly branch: string;
    readonly from: { readonly vmId: VmId; readonly branch: string };
  }) => Effect.Effect<{ readonly branch: string }, GitCommandError | VmBranchStartError>;
  /** Gives a branch that `start` recorded another name, before the thread works on it. */
  readonly rename: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
    readonly oldBranch: string;
    readonly newBranch: string;
    readonly exactName?: boolean;
  }) => Effect.Effect<{ readonly branch: string }, GitCommandError | VmBranchStartError>;
  /** What of the project folder the remote doesn't have, by the last fetch. */
  readonly localChanges: (cwd: string) => Effect.Effect<VcsVmLocalChangesResult, GitCommandError>;
  /**
   * Records the project folder's commit and uncommitted files for a VM that isn't made yet, while the
   * commit is the one the user was shown. With `existing` the VM works on the checked-out branch;
   * otherwise `start` gives a new one what was recorded. Nothing in the folder changes.
   */
  readonly captureFolder: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
    readonly shown: OrchestrationV2LaunchLocalChanges;
    readonly existing: boolean;
  }) => Effect.Effect<void, GitCommandError | PlatformError | VmLocalChangesError>;
  /** Takes back `captureFolder`, for a launch that failed or is tried again without the changes. */
  readonly dropFolder: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
  }) => Effect.Effect<void, GitCommandError>;
  /** Ends the note that a captured folder still has no thread: the launch was accepted. */
  readonly keepFolder: (vmId: VmId) => Effect.Effect<void>;
  /** The folders this server captured whose launch neither made a thread nor took them back. */
  readonly unclaimedFolders: Effect.Effect<
    ReadonlyArray<{ readonly vmId: VmId; readonly cwd: string }>
  >;
  /** Takes back a `start` whose branch nothing came of. */
  readonly drop: (input: {
    readonly vmId: VmId;
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<void, GitCommandError>;
  /** The hosts of the remote that VMs fetch from and push to, by its own address. */
  readonly remoteHosts: (cwd: string) => Effect.Effect<ReadonlyArray<string>, GitCommandError>;
  readonly pullRequestEnds: (input: {
    readonly cwd: string;
    readonly vmId: VmId;
    readonly branch: string;
  }) => Effect.Effect<VmPullRequestEnds, GitCommandError>;
  /**
   * Whether the project's remote has the branch now, or the repository that pushes to `pushedTo` go
   * to. Undefined when it doesn't answer.
   */
  readonly onRemote: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly pushedTo?: string;
  }) => Effect.Effect<boolean | undefined, GitCommandError>;
  /** Drops the refs that the host kept for a thread that is gone. */
  readonly forget: (input: {
    /** Absent while others work in its VM, whose refs those need. */
    readonly vmId?: VmId | undefined;
    readonly cwd: string;
    /** Its branch when no other thread is on it, whose pull request's head goes as well. */
    readonly unusedBranch?: string | undefined;
  }) => Effect.Effect<void, GitCommandError>;
}>("t3/vm/VmBranches", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const notProvided = (startPoint: string, branch: string) =>
      Effect.fail(new VmBranchStartError({ startPoint, branch, reason: "not-provided" }));
    return {
      find: () => Effect.succeed({ remote: "none", served: false, asked: false }),
      list: () =>
        Effect.succeed({
          refs: [],
          isRepo: true,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        }),
      defaultBranch: () => Effect.succeed(null),
      fetchedElsewhere: () => Effect.succeed(null),
      lastFetched: () => Effect.succeed(null),
      start: ({ startPoint, branch }) => notProvided(startPoint, branch),
      startFromVm: ({ from, branch }) => notProvided(from.branch, branch),
      rename: ({ oldBranch, newBranch }) => notProvided(oldBranch, newBranch),
      localChanges: () =>
        Effect.succeed({
          head: null,
          branch: null,
          unpushedCommits: 0,
          uncommittedFiles: 0,
          fingerprint: "none",
          newFiles: { count: 0, names: [] },
          remoteAhead: false,
        }),
      captureFolder: () => Effect.fail(new VmLocalChangesError({ reason: "not-provided" })),
      dropFolder: () => Effect.void,
      keepFolder: () => Effect.void,
      unclaimedFolders: Effect.succeed([]),
      drop: () => Effect.void,
      remoteHosts: () => Effect.succeed([]),
      pullRequestEnds: () => Effect.succeed({ kind: "none" }),
      onRemote: () => Effect.undefined,
      forget: () => Effect.void,
    };
  },
}) {}

const make = Effect.gen(function* (): Effect.fn.Return<
  Context.Service.Shape<typeof VmBranches>,
  never,
  | Digest.Digest
  | GitVcsDriver.GitVcsDriver
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = yield* makeLocalChanges();
  const fetchMirror = yield* VmMirrorFetch;
  // Two launches often generate one name; the second must see that the first took it.
  const naming = yield* Semaphore.make(1);
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;

  const read = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "VmBranches.read",
        cwd,
        args,
        env: AS_STORED,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_REFS_BYTES,
      })
      .pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout : "")));

  /** Like `read`, but a Git that broke off is an error, not a repository without what was asked. */
  const readOrFail: typeof read = (cwd, args) =>
    git
      .execute({
        operation: "VmBranches.readOrFail",
        cwd,
        args,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_REFS_BYTES,
      })
      .pipe(
        Effect.flatMap(({ exitCode, stdout }) =>
          exitCode >= 128
            ? Effect.fail(
                new GitCommandError({
                  operation: "VmBranches.readOrFail",
                  command: "git",
                  cwd,
                  exitCode,
                  detail: "Git could not read the project's remotes.",
                }),
              )
            : Effect.succeed(exitCode === 0 ? stdout : ""),
        ),
      );

  const readAddresses = Effect.fn("VmBranches.readAddresses")(function* (
    cwd: string,
    remote: string,
    ask: typeof read = read,
  ) {
    const list = (...options: ReadonlyArray<string>) =>
      ask(cwd, ["remote", "get-url", ...options, "--all", "--", remote]).pipe(
        Effect.map((stdout) => stdout.split("\n").filter(Boolean)),
      );
    const [fetch, push] = yield* Effect.all([list(), list("--push")], { concurrency: "unbounded" });
    return { fetch: fetch[0], push };
  });

  const readRepository = Effect.fn("VmBranches.readRepository")(function* (
    cwd: string,
    ask: typeof read = read,
  ) {
    const [config, refs] = yield* Effect.all(
      [ask(cwd, GIT_CONFIG_ARGS), ask(cwd, gitRefsArgs(VM_THREAD_REFS))],
      { concurrency: "unbounded" },
    );
    const parsed = parseGitConfig(config);
    const project = projectRemote(parsed);
    return {
      config:
        project.kind === "remote"
          ? withAddresses(parsed, project.remote, yield* readAddresses(cwd, project.remote, ask))
          : parsed,
      ...parseGitRefs(refs),
    };
  });

  /** The default branch of a project without a remote. */
  const localDefaultBranch = Effect.fnUntraced(function* (cwd: string, { commits }: GitRefs) {
    const branches = branchesUnder(commits, HEADS);
    const checkedOut = branchNameFromHeadRef(yield* read(cwd, ["symbolic-ref", "--quiet", "HEAD"]));
    return [checkedOut ?? "main", "main", "master"].find((name) => branches.has(name));
  });

  /** The commits of the user's own branch that are not in the one a VM gets. */
  const countUnpushed = Effect.fn("VmBranches.countUnpushed")(function* (
    cwd: string,
    { config, commits }: GitRefs & { readonly config: GitConfig },
    remote: string,
    branch: string,
  ) {
    const local = commits.get(`${HEADS}${branch}`);
    const { own } = servedBranches(config, commits, { branch });
    if (local === undefined || own === undefined) return undefined;
    // The user's own push or fetch can be newer than the mirror.
    const tracked = commits.get(`refs/remotes/${remote}/${branch}`);
    const count = Number.parseInt(
      yield* read(cwd, [
        "rev-list",
        "--count",
        local,
        "--not",
        own,
        ...(tracked === undefined ? [] : [tracked]),
      ]),
      10,
    );
    return Number.isNaN(count) ? undefined : count;
  });

  /** The branch a remote's HEAD names; null when it has none, undefined when it doesn't answer. */
  const askDefaultBranch = Effect.fn("VmBranches.askDefaultBranch")(
    function* (cwd: string, remote: string) {
      const { exitCode, stdout } = yield* git.execute({
        operation: "VmBranches.askDefaultBranch",
        cwd,
        args: remoteHeadArgs(remote),
        env: NON_INTERACTIVE_GIT_ENV,
        allowNonZeroExit: true,
        timeoutMs: ASK_TIMEOUT_MS,
      });
      return exitCode === 0 ? parseRemoteHead(stdout) : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** What a VM gets of `commits` from elsewhere than the project's remote. */
  const withoutRemote = (commits: GitRefs["commits"], remote: string) =>
    new Map(
      Array.from(commits).filter(
        ([ref]) =>
          !ref.startsWith(mirrorPrefix(remote)) && !ref.startsWith(`refs/remotes/${remote}/`),
      ),
    );

  /** The branches on a remote, or on where its pushes go; undefined when it doesn't answer. */
  const askBranches = Effect.fn("VmBranches.askBranches")(
    function* (cwd: string, remote: string, pushes: boolean) {
      const repository = pushes
        ? pushRepository(remote, yield* readAddresses(cwd, remote))
        : { name: remote, config: [] };
      const { exitCode, stdout } = yield* git.execute({
        operation: "VmBranches.askBranches",
        cwd,
        args: ["ls-remote", "--quiet", "--heads", "--", repository.name],
        env: {
          ...NON_INTERACTIVE_GIT_ENV,
          ...gitConfigEntriesEnv(environment, repository.config, platform),
        },
        allowNonZeroExit: true,
        timeoutMs: ASK_TIMEOUT_MS,
        maxOutputBytes: MAX_REFS_BYTES,
      });
      return exitCode === 0
        ? stdout.split("\n").flatMap((line) => line.split("\trefs/heads/")[1] ?? [])
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** The branches a new one would clash with, for a name whose pushes go to `remote`. */
  const branchesOn = Effect.fn("VmBranches.branchesOn")(function* (
    cwd: string,
    commits: ReadonlyMap<string, string>,
    remote: string,
    pushes: boolean,
  ) {
    const asked = yield* askBranches(cwd, remote, pushes);
    return (
      asked ??
      [pushes ? pushMirrorPrefix(remote) : mirrorPrefix(remote), `refs/remotes/${remote}/`].flatMap(
        (prefix) => Array.from(branchesUnder(commits, prefix).keys()),
      )
    );
  });

  const updateRefs = (cwd: string, commands: ReadonlyArray<string>) =>
    commands.length === 0
      ? Effect.void
      : git
          .execute({
            operation: "VmBranches.updateRefs",
            cwd,
            args: ["update-ref", "--stdin"],
            stdin: commands.map((command) => `${command}\n`).join(""),
          })
          .pipe(Effect.asVoid);

  /**
   * The name nearest to `wanted` that no branch has, here or where its pushes would go. What a
   * branch of that name left in the config decides the latter, and can rule the name out.
   */
  const freeName = Effect.fn("VmBranches.freeName")(function* (
    cwd: string,
    config: GitConfig,
    commits: ReadonlyMap<string, string>,
    known: ReadonlyArray<string>,
    wanted: string,
  ) {
    const taken = [...known];
    const asked = new Set<string>();
    for (;;) {
      const branch = availableBranchName(taken, wanted);
      const target = branchTarget(config, branch);
      if (target.kind === "local") return branch;
      if (target.kind === "refused" || target.recorded) {
        taken.push(branch);
        continue;
      }
      if (asked.has(target.remote)) return branch;
      asked.add(target.remote);
      if (pushesElsewhere(config, target.remote)) {
        taken.push(...(yield* branchesOn(cwd, commits, target.remote, true)));
      }
    }
  });

  const record = Effect.fn("VmBranches.record")(function* (
    input: {
      readonly vmId: VmId;
      readonly cwd: string;
      readonly branch: string;
      readonly startPoint: string;
      readonly anyName: boolean;
      readonly taken?: ReadonlyArray<string>;
    },
    commit: string,
    /** What of the project folder comes on top of it, uncommitted. */
    changes?: string,
  ) {
    const { config, commits } = yield* readRepository(input.cwd);
    const own = vmThreadRefPrefix(input.vmId);
    const project = projectRemote(config);
    const taken = [
      ...(input.taken ?? []),
      ...branchesUnder(commits, "refs/heads/").keys(),
      ...vmStartBranches(Array.from(commits.keys()).filter((ref) => !ref.startsWith(own))),
      ...(project.kind === "remote"
        ? yield* branchesOn(input.cwd, commits, project.remote, false)
        : []),
    ];
    const branch = yield* freeName(input.cwd, config, commits, taken, input.branch);
    if (branch !== input.branch && !input.anyName) {
      return yield* new VmBranchStartError({
        startPoint: input.startPoint,
        branch: input.branch,
        reason: "branch-exists",
      });
    }
    const ref = vmStartRef(input.vmId, branch);
    const uncommitted = vmUncommittedRef(input.vmId, branch);
    yield* updateRefs(input.cwd, [
      `update ${ref} ${commit}`,
      // Without any, those of an earlier branch of the name.
      changes === undefined ? `delete ${uncommitted}` : `update ${uncommitted} ${changes}`,
    ]).pipe(
      // Git may have written it before the call failed, and no caller learns of its name.
      Effect.onError(() =>
        commits.has(ref)
          ? Effect.void
          : Effect.ignore(updateRefs(input.cwd, [`delete ${ref}`, `delete ${uncommitted}`])),
      ),
    );
    return { branch };
  });

  const isAncestor = (cwd: string, ancestor: string, commit: string) =>
    git
      .execute({
        operation: "VmBranches.isAncestor",
        cwd,
        args: ["merge-base", "--is-ancestor", ancestor, commit],
        env: AS_STORED,
        allowNonZeroExit: true,
      })
      .pipe(Effect.map(({ exitCode }) => exitCode === 0));

  /** Whether any remote had it at the last fetch, so that a VM may get it. */
  const isOnRemote = (cwd: string, commit: string) =>
    read(cwd, [
      "for-each-ref",
      "--count=1",
      `--contains=${commit}`,
      "refs/remotes",
      "refs/t3/mirror",
      "refs/t3/push-mirror",
      "refs/t3/pull-request",
    ]).pipe(Effect.map((holders) => holders !== ""));

  /** Whether the remote's branch has commits that `head`, the folder's own, lacks. */
  const isRemoteAhead = Effect.fnUntraced(function* (
    cwd: string,
    { config, commits }: GitRefs & { readonly config: GitConfig },
    { head, branch }: { readonly head: string; readonly branch: string },
  ) {
    if (projectRemote(config).kind !== "remote") return false;
    const { own } = servedBranches(config, commits, { branch });
    return own !== undefined && own !== head && !(yield* isAncestor(cwd, own, head));
  });

  /**
   * The Git LFS files in `commits`, by the pointers in them that the remote's commits don't have. Only
   * a push from the folder uploads their content: a VM has just the pointers, and its push would leave
   * the remote with them.
   */
  const unpushedLfsFiles = Effect.fn("VmBranches.unpushedLfsFiles")(function* (
    cwd: string,
    commits: ReadonlyArray<string>,
  ) {
    const ask = (args: ReadonlyArray<string>, stdin?: string) =>
      git
        .execute({
          operation: "VmBranches.unpushedLfsFiles",
          cwd,
          args,
          env: AS_STORED,
          maxOutputBytes: MAX_REFS_BYTES,
          ...(stdin === undefined ? {} : { stdin }),
        })
        .pipe(Effect.map(({ stdout }) => stdout));
    const names = new Map(
      (yield* ask([
        "rev-list",
        "--objects",
        `--filter=combine:object:type=blob+blob:limit=${MAX_LFS_POINTER_BYTES + 1}`,
        ...commits,
      ]))
        .split("\n")
        .flatMap((line) => {
          const space = line.indexOf(" ");
          return space < 0 || space === line.length - 1
            ? []
            : [[line.slice(0, space), line.slice(space + 1)] as const];
        }),
    );
    const pointers = yield* Effect.forEach(
      Arr.chunksOf(Array.from(names.keys()), BLOBS_AT_ONCE),
      (ids) =>
        ask(
          ["cat-file", "--batch=%(objectname) %(objecttype)"],
          ids.map((id) => `${id}\n`).join(""),
        ).pipe(Effect.map((stdout) => Array.from(stdout.matchAll(LFS_POINTERS), ([, id]) => id!))),
    );
    return pointers.flat().flatMap((id) => names.get(id) ?? []);
  });

  /** Arguments that leave out the commits that where the VM's branches come from or its pushes go has. */
  const notPushed = (config: GitConfig, remote: string) => [
    "--not",
    ...[remote, defaultPushRemote(config, remote)].flatMap((name) => [
      `--glob=refs/remotes/${name}/*`,
      `--glob=${mirrorPrefix(name)}*`,
      `--glob=${pushMirrorPrefix(name)}*`,
    ]),
  ];

  // A note from before a folder is captured until its launch settles, for a server that ends in
  // between. It is beside the database that has the threads, so it stands for this server's own
  // captures: the repository's refs don't say which of several servers made them.
  const unclaimedDirectory = path.join(stateDir, "vm-folder-captures");
  const unclaimedFile = (vmId: VmId) =>
    path.join(unclaimedDirectory, `${Base64Url.encode(vmId)}.json`);
  const noteUnclaimed = Effect.fnUntraced(function* (capture: { vmId: VmId; cwd: string }) {
    yield* fileSystem.makeDirectory(unclaimedDirectory, { recursive: true });
    yield* fileSystem.writeFileString(
      unclaimedFile(capture.vmId),
      yield* encodeUnclaimedFolder({ ...capture, stateDir }).pipe(Effect.orDie),
    );
  });
  const keepFolder = Effect.fn("VmBranches.keepFolder")(function* (vmId: VmId) {
    yield* fileSystem
      .remove(unclaimedFile(vmId), { force: true })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /** Deletes the refs of a VM's captured folder, and the starts that it was captured for. */
  const dropFolder = Effect.fn("VmBranches.dropFolder")(function* ({
    vmId,
    cwd,
  }: {
    readonly vmId: VmId;
    readonly cwd: string;
  }) {
    const own = vmThreadRefPrefix(vmId);
    const { commits } = parseGitRefs(yield* read(cwd, gitRefsArgs(own)));
    const captured = commits.get(vmFolderCommitRef(vmId));
    if (captured === undefined) return yield* keepFolder(vmId);
    const kept = new Set([vmFolderCommitRef(vmId), vmFolderChangesRef(vmId)]);
    yield* updateRefs(
      cwd,
      Array.from(commits)
        .filter(
          ([name, commit]) =>
            kept.has(name) ||
            name.startsWith(vmUncommittedPrefix(vmId)) ||
            (name.startsWith(`${own}start/`) && commit === captured),
        )
        .map(([name]) => `delete ${name}`),
    );
    yield* keepFolder(vmId);
  });

  const find = Effect.fn("VmBranches.find")(function* ({
    cwd,
    branch,
  }: {
    readonly cwd: string;
    readonly branch: string;
  }) {
    const { config, commits } = yield* readRepository(cwd);
    const project = projectRemote(config);
    if (project.kind !== "remote") {
      return {
        remote: project.kind,
        served: servedBranches(config, commits, { branch }).own !== undefined,
        asked: true,
      };
    }
    const asked = yield* askBranches(cwd, project.remote, false);
    if (asked?.includes(branch)) return { remote: project.kind, served: true, asked: true };
    // What the remote's branches don't include comes from where pushes go or a pull request.
    const known = asked === undefined ? commits : withoutRemote(commits, project.remote);
    if (servedBranches(config, known, { branch }).own !== undefined) {
      return { remote: project.kind, served: true, asked: true };
    }
    const target = branchTarget(config, branch);
    const elsewhere =
      target.kind === "remote" && pushesElsewhere(config, target.remote) ? target : undefined;
    const there = elsewhere && (yield* askBranches(cwd, elsewhere.remote, true));
    return {
      remote: project.kind,
      served: elsewhere !== undefined && there?.includes(elsewhere.head) === true,
      asked: asked !== undefined && (elsewhere === undefined || there !== undefined),
    };
  });

  return {
    find,

    list: Effect.fn("VmBranches.list")(function* (input) {
      const { cwd, query } = input;
      // A reload after the host's own fetch: that one leaves the mirror this list reads alone.
      if (input.fetch === true || input.refresh === true) yield* fetchMirror(cwd);
      const repository = yield* readRepository(cwd);
      const project = projectRemote(repository.config);
      const remote = project.kind === "remote" ? project.remote : undefined;
      const { branches } = servedBranches(repository.config, repository.commits, undefined);
      const byDate = yield* read(cwd, [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(objectname)",
        ...(remote === undefined
          ? [HEADS.slice(0, -1)]
          : ["refs/t3/mirror", "refs/t3/push-mirror", "refs/t3/pull-request", "refs/remotes"]),
      ]);
      const age = new Map(byDate.split("\n").map((commit, index) => [commit, index]));
      const defaultBranch =
        remote !== undefined
          ? (remoteDefaultBranch(repository.config, repository, remote) ??
            // A big repository's first fetch takes longer than the list waits.
            (input.fetch === true ? yield* askDefaultBranch(cwd, remote) : undefined))
          : project.kind === "none"
            ? yield* localDefaultBranch(cwd, repository)
            : undefined;
      const rank = (ref: VcsRef) => (ref.name === query ? 0 : ref.isDefault ? 1 : 2);
      const refs = filterBranchesForListQuery(
        Array.from(branches, ([name, commit]) => ({ name, age: age.get(commit) ?? age.size }))
          .toSorted((left, right) => left.age - right.age)
          .map(({ name }) => ({
            name,
            current: false,
            isDefault: name === defaultBranch,
            worktreePath: null,
          })),
        query,
      ).toSorted((left, right) => rank(left) - rank(right));
      const page = paginateBranches({ refs, cursor: input.cursor, limit: input.limit });
      let queryMissing = false;
      if (input.fetch === true && query !== undefined && !branches.has(query)) {
        // The list leaves out what was pushed since the last fetch, or while no fetch got through.
        const { served, asked } = yield* find({ cwd, branch: query });
        queryMissing = !served && asked;
      }
      const unpushedCommits =
        remote !== undefined && page.refs[0] !== undefined && page.refs[0].name === query
          ? yield* countUnpushed(cwd, repository, remote, query)
          : undefined;
      return {
        refs: page.refs.map((ref) =>
          ref.name === query && unpushedCommits !== undefined ? { ...ref, unpushedCommits } : ref,
        ),
        isRepo: true,
        hasPrimaryRemote: project.kind !== "none",
        nextCursor: page.nextCursor,
        totalCount: page.totalCount,
        ...(queryMissing ? { queryMissing } : {}),
      };
    }),

    defaultBranch: Effect.fn("VmBranches.defaultBranch")(function* (cwd) {
      const repository = yield* readRepository(cwd);
      const project = projectRemote(repository.config);
      if (project.kind === "several") return null;
      if (project.kind === "none") {
        const branch = yield* localDefaultBranch(cwd, repository);
        return branch === undefined ? null : { remote: null, branch };
      }
      const { remote } = project;
      const asked = yield* askDefaultBranch(cwd, remote);
      const branch =
        asked === undefined ? remoteDefaultBranch(repository.config, repository, remote) : asked;
      return branch == null ? null : { remote, branch };
    }),

    fetchedElsewhere: Effect.fn("VmBranches.fetchedElsewhere")(function* ({ cwd, branch }) {
      const { config, commits } = yield* readRepository(cwd);
      const project = projectRemote(config);
      if (project.kind !== "remote") return null;
      return servedBranches(config, withoutRemote(commits, project.remote), { branch }).own ?? null;
    }),

    lastFetched: Effect.fn("VmBranches.lastFetched")(function* ({ cwd, remote, branch }) {
      const { commits } = yield* readRepository(cwd);
      const mirrored = commits.get(`${mirrorPrefix(remote)}${branch}`);
      const tracked = commits.get(`refs/remotes/${remote}/${branch}`);
      if (mirrored === undefined || tracked === undefined) return mirrored ?? tracked ?? null;
      return (yield* isAncestor(cwd, mirrored, tracked)) ? tracked : mirrored;
    }),

    start: Effect.fn("VmBranches.start")(function* (input) {
      const { cwd, startPoint, vmId } = input;
      if (input.fromFolder === true) {
        const { commits } = parseGitRefs(yield* read(cwd, gitRefsArgs(vmThreadRefPrefix(vmId))));
        const captured = commits.get(vmFolderCommitRef(vmId));
        if (captured !== undefined) {
          return yield* naming.withPermit(
            record(input, captured, commits.get(vmFolderChangesRef(vmId))),
          );
        }
      }
      const failed = (reason: VmBranchStartError["reason"]) =>
        new VmBranchStartError({ startPoint, branch: input.branch, reason });
      const commit = (yield* read(cwd, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        // `:/text` is a commit search, which takes no suffix; `-` is the previous checkout.
        startPoint.startsWith(":")
          ? startPoint
          : `${startPoint === "-" ? "@{-1}" : startPoint}^{commit}`,
      ])).trim();
      if (commit === "") return yield* failed("not-found");
      const { config } = yield* readRepository(cwd);
      const { kind } = projectRemote(config);
      if (kind === "several") return yield* failed("several-remotes");
      if (kind === "remote" && !(yield* isOnRemote(cwd, commit))) {
        return yield* failed("not-on-remote");
      }
      return yield* naming.withPermit(record(input, commit));
    }),

    startFromVm: Effect.fn("VmBranches.startFromVm")(function* ({ from, ...input }) {
      yield* fetchMirror(input.cwd);
      const { config, commits } = yield* readRepository(input.cwd);
      const failed = (reason: VmBranchStartError["reason"]) =>
        new VmBranchStartError({ startPoint: from.branch, branch: input.branch, reason });
      const { kind } = projectRemote(config);
      if (kind === "several") return yield* failed("several-remotes");
      const pushed = commits.get(vmPushedRef(from.vmId, from.branch));
      // As the git route has it for that VM itself, but for what only it was given to keep.
      const commit =
        (pushed === undefined ? commits.get(vmStartRef(from.vmId, from.branch)) : undefined) ??
        servedBranches(config, commits, { branch: from.branch, pushed }).own ??
        pushed;
      if (commit === undefined) return yield* failed("not-found");
      // The user gave the folder's own commits to that VM alone.
      if (
        kind === "remote" &&
        commit === commits.get(vmFolderCommitRef(from.vmId)) &&
        !(yield* isOnRemote(input.cwd, commit))
      ) {
        return yield* failed("parent-not-on-remote");
      }
      return yield* naming.withPermit(
        record({ ...input, startPoint: from.branch, anyName: true }, commit),
      );
    }),

    rename: Effect.fn("VmBranches.rename")(function* ({
      oldBranch,
      newBranch,
      exactName,
      ...input
    }) {
      const { commits } = parseGitRefs(
        yield* read(input.cwd, gitRefsArgs(vmThreadRefPrefix(input.vmId))),
      );
      const commit = commits.get(vmStartRef(input.vmId, oldBranch));
      if (commit === undefined) {
        return yield* new VmBranchStartError({
          startPoint: oldBranch,
          branch: newBranch,
          reason: "not-found",
        });
      }
      return yield* naming.withPermit(
        record(
          { ...input, branch: newBranch, startPoint: oldBranch, anyName: exactName !== true },
          commit,
          commits.get(vmUncommittedRef(input.vmId, oldBranch)),
        ),
      );
    }),

    drop: Effect.fn("VmBranches.drop")(function ({ vmId, cwd, branch }) {
      return updateRefs(cwd, [
        `delete ${vmStartRef(vmId, branch)}`,
        `delete ${vmUncommittedRef(vmId, branch)}`,
      ]);
    }),

    localChanges: Effect.fn("VmBranches.localChanges")(function* (cwd) {
      const [state, repository] = yield* Effect.all([folder.show(cwd), readRepository(cwd)], {
        concurrency: "unbounded",
      });
      const { head, branch, uncommittedFiles, fingerprint, newFiles } = state;
      const project = projectRemote(repository.config);
      const commits =
        head === null || project.kind !== "remote"
          ? undefined
          : [head, ...notPushed(repository.config, project.remote)];
      const unpushed =
        commits === undefined
          ? 0
          : Number.parseInt(yield* read(cwd, ["rev-list", "--count", ...commits]), 10) || 0;
      const lfsFiles =
        commits === undefined || unpushed === 0 ? [] : yield* unpushedLfsFiles(cwd, commits);
      const problem =
        state.problem ??
        (project.kind === "several"
          ? problemOf("several-remotes")
          : lfsFiles.length > 0
            ? problemOf("lfs-unpushed", lfsFiles)
            : undefined);
      return {
        head,
        branch,
        unpushedCommits: unpushed,
        uncommittedFiles,
        fingerprint,
        newFiles,
        remoteAhead:
          head !== null &&
          branch !== null &&
          (yield* isRemoteAhead(cwd, repository, { head, branch })),
        ...(problem === undefined ? {} : { problem }),
      };
    }),

    captureFolder: Effect.fn("VmBranches.captureFolder")(function* ({
      vmId,
      cwd,
      shown,
      existing,
    }) {
      const { branch } = shown;
      const failed = (reason: VmLocalChangesError["reason"]) =>
        new VmLocalChangesError({ reason, branch });
      // Pushed since, the branch would only be refused at the agent's first push.
      if (existing) yield* fetchMirror(cwd);
      const repository = yield* readRepository(cwd);
      const project = projectRemote(repository.config);
      if (project.kind === "several") return yield* failed("several-remotes");
      const { commit, changes } = yield* folder.capture(cwd, shown);
      if (existing && (yield* isRemoteAhead(cwd, repository, shown))) {
        return yield* failed("remote-ahead");
      }
      const lfsFiles =
        project.kind === "remote"
          ? yield* unpushedLfsFiles(cwd, [commit, ...notPushed(repository.config, project.remote)])
          : [];
      if (lfsFiles.length > 0) {
        return yield* new VmLocalChangesError(problemOf("lfs-unpushed", lfsFiles));
      }
      // What an earlier try of the launch left.
      yield* dropFolder({ vmId, cwd });
      yield* noteUnclaimed({ vmId, cwd });
      const recorded = (ref: string, value: string | undefined) =>
        value === undefined ? [] : [`update ${ref} ${value}`];
      yield* updateRefs(cwd, [
        ...recorded(vmFolderCommitRef(vmId), commit),
        ...recorded(vmFolderChangesRef(vmId), changes),
        ...(existing
          ? [
              ...recorded(vmStartRef(vmId, branch), commit),
              ...recorded(vmUncommittedRef(vmId, branch), changes),
            ]
          : []),
      ]).pipe(Effect.onError(() => Effect.ignore(dropFolder({ vmId, cwd }))));
    }),

    dropFolder,
    keepFolder,

    unclaimedFolders: Effect.gen(function* () {
      const names = yield* fileSystem.readDirectory(unclaimedDirectory);
      const found = yield* Effect.forEach(names, (name) =>
        fileSystem
          .readFileString(path.join(unclaimedDirectory, name))
          .pipe(Effect.flatMap(decodeUnclaimedFolder), Effect.option),
      );
      // In a copy of another server's state, the captures are that server's.
      return Arr.getSomes(found).filter((capture) => capture.stateDir === stateDir);
    }).pipe(Effect.orElseSucceed(() => [])),

    remoteHosts: Effect.fn("VmBranches.remoteHosts")(function* (cwd) {
      const project = projectRemote(parseGitConfig(yield* read(cwd, GIT_CONFIG_ARGS)));
      if (project.kind !== "remote") return [];
      const { fetch, push } = yield* readAddresses(cwd, project.remote);
      return [...(fetch === undefined ? [] : [fetch]), ...push].flatMap(
        (address) => parseGitRemoteHost(address)?.hostname ?? [],
      );
    }),

    pullRequestEnds: Effect.fn("VmBranches.pullRequestEnds")(function* ({ cwd, vmId, branch }) {
      const { config, commits } = yield* readRepository(cwd, readOrFail);
      const project = projectRemote(config);
      if (project.kind !== "remote") return { kind: project.kind };
      const address = config.get(`remote.${project.remote}.url`);
      if (address === undefined) return { kind: "none" as const };
      const target = branchTarget(config, branch);
      const pushAddress =
        target.kind === "remote"
          ? (yield* readAddresses(cwd, target.remote, readOrFail)).push[0]
          : undefined;
      return {
        kind: "remote" as const,
        address,
        head:
          target.kind === "remote" && pushAddress !== undefined
            ? {
                kind: "branch" as const,
                remote: target.remote,
                address: pushAddress,
                branch: target.head,
                pushed: commits.has(vmPushedRef(vmId, branch)),
              }
            : { kind: "refused" as const },
      };
    }),

    onRemote: Effect.fn("VmBranches.onRemote")(function* ({ cwd, branch, pushedTo }) {
      const project = projectRemote(parseGitConfig(yield* read(cwd, GIT_CONFIG_ARGS)));
      if (project.kind !== "remote") return undefined;
      const branches = yield* askBranches(cwd, pushedTo ?? project.remote, pushedTo !== undefined);
      return branches?.includes(branch);
    }),

    forget: Effect.fn("VmBranches.forget")(function* ({ vmId, cwd, unusedBranch }) {
      const own = vmId === undefined ? undefined : vmThreadRefPrefix(vmId);
      const refs = parseGitRefs(yield* read(cwd, gitRefsArgs(...(own === undefined ? [] : [own]))));
      yield* updateRefs(
        cwd,
        Array.from(refs.commits.keys())
          .filter(
            (name) =>
              (own !== undefined && name.startsWith(own)) ||
              (unusedBranch !== undefined && name === pullRequestHeadRef(unusedBranch)),
          )
          .map((name) => `delete ${name}`),
      );
    }),
  };
});

export const layer = Layer.effect(VmBranches, make);
