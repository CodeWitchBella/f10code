/**
 * Where a VM thread's branch comes from. The guest gets a project's branches from its `origin`, or
 * from its repository without one, and a new branch exists only in the guest until it pushes it.
 * So the host keeps just where it starts, in a ref of the thread (`refs/t3/vm/...`), and never
 * makes a branch in the user's repository.
 */
import { GitCommandError, ThreadId } from "@t3tools/contracts";
import {
  branchesUnder,
  GIT_CONFIG_ARGS,
  gitRefsArgs,
  hasRemote,
  parseGitConfig,
  parseGitRefs,
  servedBranches,
  VM_THREAD_REFS,
  vmStartBranches,
  vmStartRef,
  vmThreadRefPrefix,
} from "@t3tools/vm-firecracker/git-refs";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { availableBranchName } from "../vcs/gitRefs.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const MAX_REFS_BYTES = 64 * 1024 * 1024;
// A launch waits for it, so an unreachable origin must not hold it long.
const FETCH_TIMEOUT = "20 seconds";

export class VmBranchStartError extends Schema.TaggedError<VmBranchStartError>()(
  "VmBranchStartError",
  {
    startPoint: Schema.String,
    reason: Schema.Literals(["not-on-origin", "not-found", "branch-exists", "not-provided"]),
    branch: Schema.String,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-on-origin":
        return `A VM thread starts from what is on the project's origin, and "${this.startPoint}" isn't there yet. Push it first, or start from a branch that is on origin.`;
      case "not-found":
        return `The project's repository has no "${this.startPoint}" to start a VM thread from. Start from another branch.`;
      case "branch-exists":
        return `There is already a branch "${this.branch}", or one whose name rules it out. Choose another name for the new branch.`;
      case "not-provided":
        return "This server runs no VM threads.";
    }
  }
}

export interface VmBranchServed {
  /** Whether the project has an `origin`, so whether a branch only in its repository counts. */
  readonly origin: boolean;
  readonly served: boolean;
}

export class VmBranches extends Context.Reference<{
  /** Whether a VM would get this branch, asking `origin` when it wasn't fetched yet. */
  readonly find: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<VmBranchServed, GitCommandError>;
  /**
   * Records where a thread's new branch starts and answers with its name, which differs from the
   * asked one only when `anyName` and that was taken.
   */
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly branch: string;
    readonly startPoint: string;
    readonly anyName: boolean;
  }) => Effect.Effect<{ readonly branch: string }, GitCommandError | VmBranchStartError>;
  /** Gives a branch that `start` recorded another name, before the thread works on it. */
  readonly rename: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly oldBranch: string;
    readonly newBranch: string;
    readonly exactName?: boolean;
  }) => Effect.Effect<{ readonly branch: string }, GitCommandError | VmBranchStartError>;
  /** Drops every ref the host kept for a thread that is gone: its start and local-only pushes. */
  readonly forget: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
  }) => Effect.Effect<void, GitCommandError>;
}>("t3/vm/VmBranches", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const notProvided = (startPoint: string, branch: string) =>
      Effect.fail(new VmBranchStartError({ startPoint, branch, reason: "not-provided" }));
    return {
      find: () => Effect.succeed({ origin: false, served: false }),
      start: ({ startPoint, branch }) => notProvided(startPoint, branch),
      rename: ({ oldBranch, newBranch }) => notProvided(oldBranch, newBranch),
      forget: () => Effect.void,
    };
  },
}) {}

const make = Effect.gen(function* (): Effect.fn.Return<
  Context.Service.Shape<typeof VmBranches>,
  never,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  // Two launches often generate one name; the second must see that the first took it.
  const naming = yield* Semaphore.make(1);

  const read = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "VmBranches.read",
        cwd,
        args,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_REFS_BYTES,
      })
      .pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout : "")));

  const readRepository = Effect.fn("VmBranches.readRepository")(function* (cwd: string) {
    const [config, refs] = yield* Effect.all(
      [read(cwd, GIT_CONFIG_ARGS), read(cwd, gitRefsArgs(VM_THREAD_REFS))],
      { concurrency: "unbounded" },
    );
    return { config: parseGitConfig(config), commits: parseGitRefs(refs).commits };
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

  // A thread's own earlier names don't count as taken, so a retried launch can record its start again.
  const record = Effect.fn("VmBranches.record")(function* (
    input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly branch: string;
      readonly startPoint: string;
      readonly anyName: boolean;
    },
    commit: string,
  ) {
    const { commits } = yield* readRepository(input.cwd);
    const own = vmThreadRefPrefix(input.threadId);
    const taken = [
      ...branchesUnder(commits, "refs/heads/").keys(),
      ...branchesUnder(commits, "refs/remotes/origin/").keys(),
      ...vmStartBranches(Array.from(commits.keys()).filter((ref) => !ref.startsWith(own))),
    ];
    const branch = availableBranchName(taken, input.branch);
    if (branch !== input.branch && !input.anyName) {
      return yield* new VmBranchStartError({
        startPoint: input.startPoint,
        branch: input.branch,
        reason: "branch-exists",
      });
    }
    yield* updateRefs(input.cwd, [`update ${vmStartRef(input.threadId, branch)} ${commit}`]);
    return { branch };
  });

  return {
    find: Effect.fn("VmBranches.find")(function* ({
      cwd,
      branch,
    }: {
      readonly cwd: string;
      readonly branch: string;
    }) {
      const { config, commits } = yield* readRepository(cwd);
      const origin = hasRemote(config, "origin");
      if (servedBranches(config, commits).has(branch)) return { origin, served: true };
      if (!origin) return { origin, served: false };
      yield* git
        .fetchRemoteTrackingBranch({ cwd, remoteName: "origin", remoteBranch: branch })
        .pipe(Effect.timeout(FETCH_TIMEOUT), Effect.ignore);
      const fetched = yield* readRepository(cwd);
      return { origin, served: servedBranches(fetched.config, fetched.commits).has(branch) };
    }),

    start: Effect.fn("VmBranches.start")(function* (input) {
      const { cwd, startPoint } = input;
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
      if (hasRemote(config, "origin")) {
        const holders = yield* read(cwd, [
          "for-each-ref",
          "--count=1",
          `--contains=${commit}`,
          "refs/remotes",
        ]);
        if (holders === "") return yield* failed("not-on-origin");
      }
      return yield* naming.withPermit(record(input, commit));
    }),

    rename: Effect.fn("VmBranches.rename")(function* ({
      oldBranch,
      newBranch,
      exactName,
      ...input
    }) {
      const commit = (yield* read(input.cwd, [
        "rev-parse",
        "--verify",
        "--quiet",
        vmStartRef(input.threadId, oldBranch),
      ])).trim();
      if (commit === "") {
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
        ),
      );
    }),

    forget: Effect.fn("VmBranches.forget")(function* ({ threadId, cwd }) {
      const refs = parseGitRefs(yield* read(cwd, gitRefsArgs(vmThreadRefPrefix(threadId))));
      yield* updateRefs(
        cwd,
        Array.from(refs.commits.keys())
          .filter((name) => name.startsWith(vmThreadRefPrefix(threadId)))
          .map((name) => `delete ${name}`),
      );
    }),
  };
});

export const layer = Layer.effect(VmBranches, make);
