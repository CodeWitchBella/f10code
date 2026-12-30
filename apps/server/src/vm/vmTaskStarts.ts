/**
 * Whether one more turn that a VM's agents ask for fits their limits, by what the database has.
 * `VmDelegation` asks before it starts one, and the orchestrator for a steer that its turn ended
 * without, which becomes a turn of its own.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { threadVmId, VmId } from "@t3tools/contracts/vm";
import type { VmTaskLimits } from "@t3tools/shared/vmAccess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { type VmTree, vmTreeOf } from "./VmMembers.ts";
import { vmTaskLimitsNow } from "./VmTaskRaises.ts";

/** Turns that may wait in one task's thread; each holds its message, and starts by itself. */
const MAX_QUEUED_FOLLOW_UPS = 5;
export const VM_START_WINDOW = Duration.hours(1);

/** Whether a thread has a VM of its own. */
const hasOwnVm = (tree: VmTree, threadId: ThreadId) =>
  tree.threads.get(threadId) === VmId.make(threadId);

/** The VMs made for tasks that tasks still work in, but for `except`. */
const busyTaskVms = (
  tree: VmTree,
  working: ReadonlyArray<{ readonly childThreadId: ThreadId }>,
  except: VmId | undefined,
): ReadonlySet<VmId> =>
  new Set(
    working.flatMap(({ childThreadId }) => {
      const vmId = tree.threads.get(childThreadId);
      return vmId === undefined || vmId === except || !tree.vmIds.has(vmId) ? [] : [vmId];
    }),
  );

export const vmStartRefusal = Effect.fn("vmStartRefusal")(function* (input: {
  readonly limits: VmTaskLimits;
  readonly tree: VmTree;
  readonly start:
    | { readonly type: "shared" | "own-vm" }
    /** A follow-up in this thread, whose own task takes no second place. */
    | { readonly type: "follow-up"; readonly threadId: ThreadId };
}) {
  const { limits, tree, start } = input;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const followUpIn = start.type === "follow-up" ? start.threadId : undefined;
  if (followUpIn !== undefined) {
    const { runs } = yield* projections.getThreadRecords(followUpIn, ["runs"], {
      runStatuses: ["queued"],
    });
    if (runs.length >= MAX_QUEUED_FOLLOW_UPS) {
      return { reason: "queue" as const, limit: MAX_QUEUED_FOLLOW_UPS };
    }
  }
  const ids = Array.from(tree.threads.keys());
  const { working, started } = yield* projections.getDelegationLoad({
    parentThreadIds: ids,
    // The first thread isn't these agents' to start.
    childThreadIds: ids.filter((id) => id !== ThreadId.make(tree.root)),
    since: DateTime.subtractDuration(yield* DateTime.now, VM_START_WINDOW),
  });
  const parentsOf = (tasks: typeof working) => tasks.map(({ parentThreadId }) => parentThreadId);
  if (start.type === "own-vm" || (followUpIn !== undefined && hasOwnVm(tree, followUpIn))) {
    const others = busyTaskVms(tree, working, followUpIn && VmId.make(followUpIn));
    if (others.size >= limits.vms) {
      return {
        reason: "vms" as const,
        limit: limits.vms,
        parentThreadIds: parentsOf(
          working.filter(({ childThreadId }) => {
            const vmId = tree.threads.get(childThreadId);
            return vmId !== undefined && others.has(vmId);
          }),
        ),
      };
    }
  } else {
    const others = working.filter(
      ({ childThreadId }) => childThreadId !== followUpIn && !hasOwnVm(tree, childThreadId),
    );
    if (others.length >= limits.running) {
      return {
        reason: "running" as const,
        limit: limits.running,
        parentThreadIds: parentsOf(others),
      };
    }
  }
  return started >= limits.startsPerHour
    ? { reason: "rate" as const, limit: limits.startsPerHour }
    : undefined;
});

/** Whether a steer from a VM's agent may become a turn, now that it can't join one. */
export const lateSteerFits = Effect.fn("lateSteerFits")(function* (
  thread: OrchestrationV2AppThread,
  senderThreadId: ThreadId | undefined,
) {
  if (thread.isolation !== "vm" || senderThreadId === undefined) return true;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sender = yield* projections.findThread(senderThreadId);
  if (sender?.isolation !== "vm") return true;
  const tree = yield* vmTreeOf(threadVmId(thread));
  const refusal = yield* vmStartRefusal({
    limits: yield* vmTaskLimitsNow(tree.root, thread.projectId),
    tree,
    start: { type: "follow-up", threadId: thread.id },
  });
  return refusal === undefined;
});
