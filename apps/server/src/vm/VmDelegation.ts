/**
 * What an agent in a VM may delegate within it. Any process in the guest can call the tools, and say
 * it is any of the VM's threads, so what runs at once and what starts in an hour count for the whole
 * VM. How deep tasks go is by the thread the caller says it is: a rule for agents that keep to it.
 */
import {
  type OrchestrationV2AppThread,
  type OrchestratorMcpThreadSendInput,
  ThreadId,
  threadVmId,
  VM_WORKTREES_PATH,
  VmId,
  vmThreadFolder,
} from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeBranchFragment } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { vmTaskLimits, type VmTaskLimits } from "@t3tools/shared/vmAccess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmBranches } from "./VmBranches.ts";
import { decodeGuestText, runGuestCommand } from "./guestCommand.ts";
import { vmMembers } from "./VmMembers.ts";
import { vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

/** Turns that may wait in one task's thread; each holds its message, and starts by itself. */
const MAX_QUEUED_FOLLOW_UPS = 5;
const LAUNCH_WINDOW = Duration.hours(1);

const FOLDER_MAX_BYTES = 64 * 1024;
const COMMAND_TIMEOUT = Duration.seconds(30);
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// The folder's commit, the newest one of it that is on the remote ("-" for none), and the VM's
// branches that a new `$1` could clash with. Not all of them: the guest decides how many there are.
const READ_FOLDER_SCRIPT = `head=$(git rev-parse --verify --quiet 'HEAD^{commit}') || exit 3
echo "$head"
if [ "$(git rev-list --count "$head" --not --remotes=origin)" = 0 ]; then
  echo "$head"
else
  base=$(git rev-list --first-parent --boundary "$head" --not --remotes=origin | sed -n 's/^-//p' | head -n 1)
  echo "\${base:--}"
fi
git for-each-ref --count=500 --format='%(refname:strip=2)' "refs/heads/$1" "refs/heads/$1-*"
`;

export class VmDelegationRefusedError extends Schema.TaggedError<VmDelegationRefusedError>()(
  "VmDelegationRefusedError",
  {
    reason: Schema.Literals([
      "running",
      "depth",
      "rate",
      "queue",
      "no-commit",
      "no-branch",
      "unavailable",
    ]),
    limit: Schema.optionalKey(Schema.Int),
    /** With `running`: whether one of them is the caller's, whose end wakes it. */
    own: Schema.optionalKey(Schema.Boolean),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const limit = this.limit ?? 0;
    switch (this.reason) {
      case "running":
        return `Not started: ${limit === 1 ? "a delegated task already runs" : `${limit} delegated tasks already run`} in this VM, the most allowed. ${
          this.own === true
            ? "Do the work here, stop a task of yours with task_cancel, or end your turn: a finished task of yours wakes you, and you can start this one then."
            : "None is yours, so nothing wakes you when one ends. Do the work here, or tell the user."
        }`;
      case "depth":
        return `Not started: in this VM, tasks go ${limit === 1 ? "one level" : `${limit} levels`} deep, and this thread is at the last. Do the work here.`;
      case "rate":
        return `Not started: agents in this VM started ${limit === 1 ? "one task or follow-up" : `${limit} tasks and follow-ups`} within the last hour, the most allowed. Do the work here, or tell the user, who can raise it in Settings.`;
      case "queue":
        return `Nothing was sent: ${limit} messages already wait in that thread, the most allowed. Wait for its answer, or send with mode 'steer' to reach the running turn.`;
      case "no-commit":
        return "Not started: a worktree starts from your last commit, and your folder has none. Commit first, or use isolation 'shared'.";
      case "no-branch":
        return `Not started: the task's branch can't be made. ${this.detail ?? ""}`.trim();
      case "unavailable":
        return "Not started: the VM didn't answer. Try again.";
    }
  }
}

const isRefusal = Schema.is(VmDelegationRefusedError);

export interface VmTaskWorktree {
  readonly path: string;
  readonly branch: string;
}

export class VmDelegation extends Context.Reference<{
  /**
   * Starts a task within its VM's limits, for `worktreeTitle` with a branch from the last commit in
   * the thread's folder and the folder for its worktree, which the child's first turn makes. One at
   * a time per VM, so that two calls can't both take the last place, or one request start twice.
   */
  readonly delegate: <A, E, R>(
    thread: OrchestrationV2AppThread,
    options: {
      /** Without one the child works in the thread's folder. */
      readonly worktreeTitle: string | undefined;
      /** Whether an earlier call with this request already started it. */
      readonly isRetry: Effect.Effect<boolean>;
    },
    start: (worktree: VmTaskWorktree | undefined) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | VmDelegationRefusedError, R>;
  /** Sends a message to a task's thread, within the VM's limits unless it joins the running turn. */
  readonly followUp: <A extends { readonly delivery: string }, E, R>(
    thread: OrchestrationV2AppThread,
    childThreadId: ThreadId,
    options: {
      readonly mode: OrchestratorMcpThreadSendInput["mode"];
      readonly isRetry: Effect.Effect<boolean>;
    },
    send: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | VmDelegationRefusedError, R>;
}>("t3/vm/VmDelegation", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const unavailable = Effect.fail(new VmDelegationRefusedError({ reason: "unavailable" }));
    return { delegate: () => unavailable, followUp: () => unavailable };
  },
}) {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workspace = yield* VmThreadWorkspace;
  const branches = yield* VmBranches;
  const vmLocks = yield* KeyedLock.make<VmId>();
  // Every start since the server did, also those that failed or restarted a turn, which leave no
  // turn of their own to count.
  const attempts = new Map<VmId, ReadonlyArray<number>>();

  const unavailable = (cause: unknown) =>
    new VmDelegationRefusedError({ reason: "unavailable", cause });
  const members = (vmId: VmId) =>
    vmMembers(vmId).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections));

  /** How many delegations lead to the thread within its VM. */
  const depthOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const seen = new Set<ThreadId>();
    let current: OrchestrationV2AppThread | null = thread;
    while (
      current !== null &&
      current.lineage.relationshipToParent === "subagent" &&
      current.lineage.parentThreadId !== null &&
      current.vmId !== undefined &&
      !seen.has(current.id)
    ) {
      seen.add(current.id);
      current = yield* projections.findThread(current.lineage.parentThreadId);
    }
    return seen.size;
  });

  const recentAttempts = Effect.fnUntraced(function* (vmId: VmId) {
    const since = (yield* Clock.currentTimeMillis) - Duration.toMillis(LAUNCH_WINDOW);
    const recent = (attempts.get(vmId) ?? []).filter((at) => at > since);
    if (recent.length === 0) attempts.delete(vmId);
    else attempts.set(vmId, recent);
    return recent;
  });
  const recordAttempt = Effect.fnUntraced(function* (vmId: VmId) {
    const now = yield* Clock.currentTimeMillis;
    attempts.set(vmId, [...(yield* recentAttempts(vmId)), now]);
  });

  /**
   * Takes one of the VM's starts. `childThreadId` names the thread of a follow-up, which takes no
   * other place while it works.
   */
  const takeStart = Effect.fn("VmDelegation.takeStart")(function* (
    thread: OrchestrationV2AppThread,
    threads: ReadonlyArray<OrchestrationV2AppThread>,
    limits: VmTaskLimits,
    childThreadId?: ThreadId,
  ) {
    const vmId = threadVmId(thread);
    const { working, started } = yield* projections.getDelegationLoad({
      parentThreadIds: threads.map(({ id }) => id),
      childThreadIds: threads.flatMap((member) => (member.vmId === undefined ? [] : [member.id])),
      since: DateTime.subtractDuration(yield* DateTime.now, LAUNCH_WINDOW),
    });
    const others = working.filter((task) => task.childThreadId !== childThreadId);
    if (others.length >= limits.running) {
      return yield* new VmDelegationRefusedError({
        reason: "running",
        limit: limits.running,
        own: others.some(({ parentThreadId }) => parentThreadId === thread.id),
      });
    }
    if (Math.max(started, (yield* recentAttempts(vmId)).length) >= limits.startsPerHour) {
      return yield* new VmDelegationRefusedError({ reason: "rate", limit: limits.startsPerHour });
    }
    yield* recordAttempt(vmId);
  });

  const limitsOf = (thread: OrchestrationV2AppThread) =>
    settings.getSettings.pipe(Effect.map((current) => vmTaskLimits(current, thread.projectId)));

  const readFolder = Effect.fn("VmDelegation.readFolder")(function* (
    thread: OrchestrationV2AppThread,
    wanted: string,
  ) {
    const handle = yield* workspace
      .prepare(vmThreadPlace(thread))
      .pipe(Effect.interruptible, Effect.timeout(COMMAND_TIMEOUT));
    const result = Option.getOrUndefined(
      yield* runGuestCommand(handle, {
        command: ["/bin/sh", "-c", READ_FOLDER_SCRIPT, "sh", wanted],
        cwd: vmThreadFolder(thread),
        maxOutputBytes: FOLDER_MAX_BYTES,
        timeout: COMMAND_TIMEOUT,
      }),
    );
    if (result?.exitCode === 3) return yield* new VmDelegationRefusedError({ reason: "no-commit" });
    if (result === undefined || result.exitCode !== 0) return yield* unavailable(result?.stderr);
    const [head = "", base = "", ...names] = decodeGuestText(result.stdout).split("\n");
    if (!OID.test(head)) return yield* unavailable("The VM named no commit.");
    return {
      handle,
      head,
      base: OID.test(base) ? base : undefined,
      names: names.filter(Boolean),
    };
  });

  /** The branch, and the folder that no other of the VM's threads works in. */
  const makeWorktree = Effect.fn("VmDelegation.makeWorktree")(
    function* (
      thread: OrchestrationV2AppThread,
      threads: ReadonlyArray<OrchestrationV2AppThread>,
      title: string,
    ) {
      // Titles often name files, whose slashes would nest the branch.
      const name = title.replaceAll("/", " ");
      const vmId = threadVmId(thread);
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return yield* unavailable("The project is gone.");
      const cwd = project.value.workspaceRoot;
      const { settings: projectSettings } = resolveProjectSettings(
        yield* settings.getSettings,
        thread.projectId,
      );
      const wanted =
        projectSettings.branchNamingMode === "static"
          ? formatGeneratedBranchName(name, {
              mode: "static",
              prefix: projectSettings.branchNamePrefix,
              instructions: "",
            })
          : sanitizeBranchFragment(name);
      const folder = yield* readFolder(thread, wanted);
      const others = threads.filter(({ id }) => id !== thread.id);
      const start = (startPoint: string) =>
        branches.start({
          vmId,
          cwd,
          branch: wanted,
          startPoint,
          anyName: true,
          taken: [...folder.names, ...threads.flatMap((member) => member.branch ?? [])],
        });
      // The start is only for a VM made anew, whose guest gets the branch from the host again: a
      // commit that is in this VM alone is lost with it, so the newest one on the remote has to do.
      const fallback = branches
        .defaultBranch(cwd)
        .pipe(
          Effect.flatMap((found) =>
            start(
              found === null
                ? "HEAD"
                : found.remote === null
                  ? found.branch
                  : `refs/remotes/${found.remote}/${found.branch}`,
            ),
          ),
        );
      const { branch } = yield* folder.base === undefined
        ? fallback
        : start(folder.base).pipe(Effect.catchTags({ VmBranchStartError: () => fallback }));
      const undo = branches.drop({ vmId, cwd, branch }).pipe(Effect.ignoreCause({ log: true }));
      yield* runGuestCommand(folder.handle, {
        command: ["git", "branch", "--no-track", branch, folder.head],
        maxOutputBytes: FOLDER_MAX_BYTES,
        timeout: COMMAND_TIMEOUT,
      }).pipe(
        Effect.flatMap((made) => {
          if (Option.isNone(made)) return Effect.fail(unavailable("git branch didn't end."));
          if (made.value.exitCode === 0) return Effect.void;
          return Effect.fail(
            new VmDelegationRefusedError({
              reason: "no-branch",
              detail: made.value.stderr.trim().slice(0, 500),
            }),
          );
        }),
        Effect.onError(() => undo),
      );
      const taken = new Set([thread, ...others].map(vmThreadFolder));
      const slug = sanitizeBranchFragment(branch)
        .replaceAll(/[^A-Za-z0-9]+/gu, "-")
        .slice(0, 80);
      let path = `${VM_WORKTREES_PATH}/${slug}`;
      for (let suffix = 2; taken.has(path); suffix += 1) {
        path = `${VM_WORKTREES_PATH}/${slug}-${suffix}`;
      }
      return { worktree: { path, branch }, undo };
    },
    Effect.catchTags({
      VmBranchStartError: (error) =>
        Effect.fail(new VmDelegationRefusedError({ reason: "no-branch", detail: error.message })),
    }),
  );

  const refuse = <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E | VmDelegationRefusedError, R>,
  ) => effect.pipe(Effect.mapError((error) => (isRefusal(error) ? error : unavailable(error))));

  return VmDelegation.of({
    delegate: Effect.fn("VmDelegation.delegate")((thread, { worktreeTitle, isRetry }, start) =>
      vmLocks.withLock(
        threadVmId(thread),
        Effect.gen(function* () {
          if (yield* isRetry) return yield* start(undefined);
          const threads = yield* Effect.gen(function* () {
            const limits = yield* limitsOf(thread);
            if ((yield* depthOf(thread)) >= limits.depth) {
              return yield* new VmDelegationRefusedError({ reason: "depth", limit: limits.depth });
            }
            const found = yield* members(threadVmId(thread));
            yield* takeStart(thread, found, limits);
            return found;
          }).pipe(refuse);
          if (worktreeTitle === undefined) return yield* start(undefined);
          const { worktree, undo } = yield* makeWorktree(thread, threads, worktreeTitle).pipe(
            refuse,
          );
          return yield* start(worktree).pipe(Effect.onError(() => undo));
        }),
      ),
    ),
    followUp: Effect.fn("VmDelegation.followUp")((thread, childThreadId, { mode, isRetry }, send) =>
      vmLocks.withLock(
        threadVmId(thread),
        Effect.gen(function* () {
          if (yield* isRetry) return yield* send;
          const steers = yield* Effect.gen(function* () {
            // Read here, since a turn that ended while this waited for the lock can't be joined.
            const { runs } = yield* projections.getThreadRecords(childThreadId, ["runs"], {
              runStatuses: ["running", "queued"],
            });
            const queued = runs.filter(({ status }) => status === "queued").length;
            const running = runs.length > queued;
            // An automatic send waits behind earlier ones, and then is a turn of its own.
            if (
              mode === "steer" ||
              (mode !== "queue" && mode !== "restart" && running && queued === 0)
            ) {
              return true;
            }
            if (queued >= MAX_QUEUED_FOLLOW_UPS) {
              return yield* new VmDelegationRefusedError({
                reason: "queue",
                limit: MAX_QUEUED_FOLLOW_UPS,
              });
            }
            yield* takeStart(
              thread,
              yield* members(threadVmId(thread)),
              yield* limitsOf(thread),
              childThreadId,
            );
            return false;
          }).pipe(refuse);
          const sent = yield* send;
          // The turn ended just then, or couldn't be joined.
          if (steers && sent.delivery !== "steered") yield* recordAttempt(threadVmId(thread));
          return sent;
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(VmDelegation, make);
