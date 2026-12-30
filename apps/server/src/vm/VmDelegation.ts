/**
 * What an agent in a VM may delegate. Any process in the guest can call the tools as any of the VM's
 * threads, and so can one in a VM made for a task, so its limits count for all of those VMs
 * together. Depth is by the claimed thread: only between VMs does it hold for a hostile guest.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { threadVmId, VM_WORKTREES_PATH, VmId, vmThreadFolder } from "@t3tools/contracts/vm";
import { formatGeneratedBranchName, sanitizeBranchFragment } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { VmTaskLimits } from "@t3tools/shared/vmAccess";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmBranches, VmBranchStartError } from "./VmBranches.ts";
import { decodeGuestText, runGuestCommand } from "./guestCommand.ts";
import { VmTaskFiles, VmTaskFilesError } from "./VmTaskFiles.ts";
import { vmMembers, type VmTree, vmTreeOf } from "./VmMembers.ts";
import { VmTaskRaises, vmTaskLimitsNow } from "./VmTaskRaises.ts";
import { VM_START_WINDOW, vmStartRefusal } from "./vmTaskStarts.ts";
import { vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

/** A finished task's VM stays up until it hibernates; so many are up for each that may work. */
const UP_VMS_PER_TASK_VM = 2;
/** Every VM keeps its disk until its last thread is deleted. */
const KEPT_VMS_PER_TASK_VM = 5;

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
      "vms",
      "vms-up",
      "vms-kept",
      "depth",
      "rate",
      "queue",
      "no-commit",
      "no-branch",
      "no-files",
      "unavailable",
    ]),
    limit: Schema.optionalKey(Schema.Int),
    /** With `running` and `vms`: whether one of them is the caller's, whose end wakes it. */
    own: Schema.optionalKey(Schema.Boolean),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const limit = this.limit ?? 0;
    switch (this.reason) {
      case "running":
        return `Not started: ${limit === 1 ? "a delegated task already runs" : `${limit} delegated tasks already run`}, the most allowed. ${whenFull(this.own)}`;
      case "vms":
        return limit === 0
          ? "Not started: the user's settings allow no task a VM of its own. Use isolation 'shared' or 'worktree', or do the work here."
          : `Not started: ${limit === 1 ? "a task already runs in a VM of its own" : `${limit} tasks already run in VMs of their own`}, the most allowed. ${whenFull(this.own)}`;
      case "vms-up":
        return "Not started: the VMs of finished tasks are still up. They stop on their own after a while. Do the work here meanwhile, or use isolation 'shared' or 'worktree'.";
      case "vms-kept":
        return `Not started: ${limit} VMs of earlier tasks are kept, the most allowed. Use isolation 'shared' or 'worktree', or tell the user, who can delete those tasks' threads.`;
      case "depth":
        return `Not started: tasks go ${limit === 1 ? "one level" : `${limit} levels`} deep, and this thread is at the last. Do the work here.`;
      case "rate":
        return `Not started: this VM's agents and their tasks started ${limit === 1 ? "one task or follow-up" : `${limit} tasks and follow-ups`} within the last hour, the most allowed. Do the work here, or ask the user for more with request_task_limit.`;
      case "queue":
        return `Nothing was sent: ${limit} messages already wait in that thread, the most allowed. Wait for its answer, or send plain text with mode 'steer' to reach the running turn.`;
      case "no-commit":
        return "Not started: a worktree starts from your last commit, and your folder has none. Commit first, or use isolation 'shared'.";
      case "no-branch":
        return `Not started: the task's branch can't be made. ${this.detail ?? ""}`.trim();
      case "no-files":
        return `Not started: a new VM starts from your files, and T3 Code couldn't take them. ${this.detail ?? ""}`.trim();
      case "unavailable":
        return "Not started: the VM didn't answer. Try again.";
    }
  }
}

const whenFull = (own: boolean | undefined) =>
  own === true
    ? "Do the work here, stop a task of yours with task_cancel, or end your turn: a finished task of yours wakes you, and you can start this one then."
    : "None is yours, so nothing wakes you when one ends. Do the work here, or tell the user.";

const isRefusal = Schema.is(VmDelegationRefusedError);
const isTaskFilesError = Schema.is(VmTaskFilesError);
const isBranchStartError = Schema.is(VmBranchStartError);

export interface VmTaskWorktree {
  readonly path: string;
  readonly branch: string;
}

/** Where a child works: its parent's folder, a Git worktree beside it, or a VM made for it. */
export type VmTaskPlace =
  | { readonly type: "shared" }
  | { readonly type: "worktree"; readonly worktree: VmTaskWorktree }
  | { readonly type: "own-vm"; readonly branch: string };

export type VmTaskIsolation =
  | { readonly type: "shared" }
  | { readonly type: "worktree"; readonly title: string }
  /** `vmId`: what the child's VM will be called. */
  | { readonly type: "own-vm"; readonly title: string; readonly vmId: VmId };

export class VmDelegation extends Context.Reference<{
  /**
   * Starts a task within the VM's limits. A worktree gets a branch from the last commit in the
   * thread's folder, and a folder that the child's first turn makes; a VM of its own the thread's
   * files as they are, on a branch from its last commit. One at a time for a VM and those of its tasks, so that two calls
   * can't both take the last place, or one request start twice.
   */
  readonly delegate: <A, E, R>(
    thread: OrchestrationV2AppThread,
    options: {
      readonly isolation: VmTaskIsolation;
      /** Whether an earlier call with this request already started it. */
      readonly isRetry: Effect.Effect<boolean>;
    },
    start: (place: VmTaskPlace) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | VmDelegationRefusedError, R>;
  /**
   * Sends a message to a task's thread. `steer` reaches the running turn or is none, when it would
   * have to start one; only that needs no place within the VM's limits.
   */
  readonly followUp: <A, E, R>(
    thread: OrchestrationV2AppThread,
    child: Parameters<typeof threadVmId>[0],
    options: {
      /** Without one the message asks for a turn of its own. */
      readonly steer: Effect.Effect<Option.Option<A>, E, R> | undefined;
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
  const taskFiles = yield* VmTaskFiles;
  const runtime = yield* VmRuntime;
  const raises = yield* VmTaskRaises;
  // Both by the first VM of a tree.
  const treeLocks = yield* KeyedLock.make<VmId>();
  // Every start since the server did, also those that failed or restarted a turn, which leave no
  // turn of their own to count.
  const attempts = new Map<VmId, ReadonlyArray<number>>();

  const unavailable = (cause: unknown) =>
    new VmDelegationRefusedError({ reason: "unavailable", cause });
  const members = (vmId: VmId) =>
    vmMembers(vmId).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections));
  const treeOf = (thread: OrchestrationV2AppThread) =>
    vmTreeOf(threadVmId(thread)).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );

  /** How many delegations lead to the thread from one that no agent in a VM made. */
  const depthOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const seen = new Set<ThreadId>();
    let current = thread;
    while (
      current.lineage.relationshipToParent === "subagent" &&
      current.lineage.parentThreadId !== null &&
      !seen.has(current.id)
    ) {
      const parent: OrchestrationV2AppThread | null = yield* projections.findThread(
        current.lineage.parentThreadId,
      );
      if (parent?.isolation !== "vm") break;
      seen.add(current.id);
      current = parent;
    }
    return seen.size;
  });

  const recentAttempts = Effect.fnUntraced(function* (root: VmId) {
    const since = (yield* Clock.currentTimeMillis) - Duration.toMillis(VM_START_WINDOW);
    const recent = (attempts.get(root) ?? []).filter((at) => at > since);
    if (recent.length === 0) attempts.delete(root);
    else attempts.set(root, recent);
    return recent;
  });
  const recordAttempt = Effect.fnUntraced(function* (root: VmId) {
    const now = yield* Clock.currentTimeMillis;
    attempts.set(root, [...(yield* recentAttempts(root)), now]);
  });

  /**
   * Whether this machine has room for one more of the tree's VMs up, and for a new one kept. Roughly:
   * a VM of a task that was let in counts only once it starts, and `lateSteerFits` doesn't ask here.
   * How many tasks may work at once in such VMs bounds what that adds.
   */
  const vmRefusal = Effect.fn("VmDelegation.vmRefusal")(function* (
    tree: VmTree,
    limits: VmTaskLimits,
    vmId: VmId,
  ) {
    const states = yield* Effect.forEach(
      Array.from(tree.vmIds).filter((id) => id !== vmId),
      (id) => Stream.runHead(runtime.state(id)),
      { concurrency: 8 },
    );
    const statuses = states.flatMap((state) => (Option.isSome(state) ? [state.value.status] : []));
    const up = statuses.filter((status) => status !== "absent" && status !== "stopped").length;
    if (up >= limits.vms * UP_VMS_PER_TASK_VM) return { reason: "vms-up" as const, limit: up };
    const kept = statuses.filter((status) => status !== "absent").length;
    return !tree.vmIds.has(vmId) && kept >= limits.vms * KEPT_VMS_PER_TASK_VM
      ? { reason: "vms-kept" as const, limit: kept }
      : undefined;
  });

  /** Takes one of the starts that the tree's agents have, for the VM the turn would bring up. */
  const takeStart = Effect.fn("VmDelegation.takeStart")(function* (
    thread: OrchestrationV2AppThread,
    tree: VmTree,
    limits: VmTaskLimits,
    start: Parameters<typeof vmStartRefusal>[0]["start"],
    vmId: VmId,
  ) {
    const refusal = yield* vmStartRefusal({ limits, tree, start }).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );
    if (refusal !== undefined) {
      return yield* new VmDelegationRefusedError({
        reason: refusal.reason,
        limit: refusal.limit,
        ...(refusal.parentThreadIds === undefined
          ? {}
          : { own: refusal.parentThreadIds.includes(thread.id) }),
      });
    }
    if ((yield* recentAttempts(tree.root)).length >= limits.startsPerHour) {
      return yield* new VmDelegationRefusedError({ reason: "rate", limit: limits.startsPerHour });
    }
    if (vmId !== threadVmId(thread)) {
      const full = yield* vmRefusal(tree, limits, vmId);
      if (full !== undefined) return yield* new VmDelegationRefusedError(full);
    }
    yield* recordAttempt(tree.root);
  });

  const limitsOf = (thread: OrchestrationV2AppThread, tree: VmTree) =>
    vmTaskLimitsNow(tree.root, thread.projectId).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, settings),
      Effect.provideService(VmTaskRaises, raises),
    );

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

  /** The project's folder, and the name a task's branch gets when it is free. */
  const branchFor = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread, title: string) {
    // Titles often name files, whose slashes would nest the branch.
    const name = title.replaceAll("/", " ");
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project)) return yield* unavailable("The project is gone.");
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
    return { cwd: project.value.workspaceRoot, wanted };
  });

  /** The branch of a VM made for a task. */
  const makeVmBranch = Effect.fn("VmDelegation.makeVmBranch")(function* (
    thread: OrchestrationV2AppThread,
    { title, vmId }: Extract<VmTaskIsolation, { readonly type: "own-vm" }>,
  ) {
    const { cwd, wanted } = yield* branchFor(thread, title);
    if (thread.branch === null) {
      return yield* new VmDelegationRefusedError({
        reason: "no-branch",
        detail: "This thread has none to start from.",
      });
    }
    const files = yield* taskFiles.take(thread);
    const { branch } = yield* branches.startFromFiles({ vmId, cwd, branch: wanted, files });
    const drop = branches.drop({ vmId, cwd, branch }).pipe(Effect.ignoreCause({ log: true }));
    const { undo } = yield* taskFiles
      .begin({ parent: thread, child: { vmId, branch }, files })
      .pipe(Effect.onError(() => drop));
    return { place: { type: "own-vm", branch } as const, undo: Effect.andThen(undo, drop) };
  });

  /** The branch, and the folder that no other of the VM's threads works in. */
  const makeWorktree = Effect.fn("VmDelegation.makeWorktree")(function* (
    thread: OrchestrationV2AppThread,
    title: string,
  ) {
    const vmId = threadVmId(thread);
    const threads = yield* members(vmId);
    const { cwd, wanted } = yield* branchFor(thread, title);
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
    return { place: { type: "worktree", worktree: { path, branch } } as const, undo };
  });

  const refuse = <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E | VmDelegationRefusedError, R>,
  ) =>
    effect.pipe(
      Effect.mapError((error) =>
        isRefusal(error)
          ? error
          : isBranchStartError(error)
            ? new VmDelegationRefusedError({ reason: "no-branch", detail: error.message })
            : isTaskFilesError(error)
              ? new VmDelegationRefusedError({
                  reason: "no-files",
                  detail: error.message,
                  cause: error,
                })
              : unavailable(error),
      ),
    );

  /** Runs one at a time for all the VMs whose limits it counts against. */
  const inTree = <A, E, R>(
    thread: OrchestrationV2AppThread,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | VmDelegationRefusedError, R> =>
    treeOf(thread).pipe(
      refuse,
      Effect.flatMap(({ root }) => treeLocks.withLock(root, effect)),
    );

  return VmDelegation.of({
    delegate: Effect.fn("VmDelegation.delegate")((thread, { isolation, isRetry }, start) =>
      inTree(
        thread,
        Effect.gen(function* () {
          if (yield* isRetry) return yield* start({ type: "shared" });
          yield* Effect.gen(function* () {
            const tree = yield* treeOf(thread);
            const limits = yield* limitsOf(thread, tree);
            if ((yield* depthOf(thread)) >= limits.depth) {
              return yield* new VmDelegationRefusedError({ reason: "depth", limit: limits.depth });
            }
            yield* takeStart(
              thread,
              tree,
              limits,
              { type: isolation.type === "own-vm" ? "own-vm" : "shared" },
              isolation.type === "own-vm" ? isolation.vmId : threadVmId(thread),
            );
          }).pipe(refuse);
          if (isolation.type === "shared") return yield* start(isolation);
          const { place, undo } = yield* isolation.type === "own-vm"
            ? makeVmBranch(thread, isolation).pipe(refuse)
            : makeWorktree(thread, isolation.title).pipe(refuse);
          return yield* start(place).pipe(Effect.onError(() => undo));
        }),
      ),
    ),
    followUp: Effect.fn("VmDelegation.followUp")((thread, child, { steer, isRetry }, send) =>
      inTree(
        thread,
        Effect.gen(function* () {
          if (yield* isRetry) return yield* send;
          const steered = steer === undefined ? Option.none() : yield* steer;
          if (Option.isSome(steered)) return steered.value;
          yield* Effect.gen(function* () {
            const tree = yield* treeOf(thread);
            yield* takeStart(
              thread,
              tree,
              yield* limitsOf(thread, tree),
              { type: "follow-up", threadId: child.id },
              threadVmId(child),
            );
          }).pipe(refuse);
          return yield* send;
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(VmDelegation, make);
