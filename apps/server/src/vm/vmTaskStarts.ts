/**
 * Whether one more turn that a VM's agents ask for fits the VM's limits, by what the database has.
 * `VmDelegation` asks before it starts one, and the orchestrator for a steer that its turn ended
 * without, which becomes a turn of its own.
 */
import { type OrchestrationV2AppThread, ThreadId, threadVmId } from "@t3tools/contracts";
import { type VmTaskLimits, vmTaskLimits } from "@t3tools/shared/vmAccess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { vmMembers } from "./VmMembers.ts";

/** Turns that may wait in one task's thread; each holds its message, and starts by itself. */
const MAX_QUEUED_FOLLOW_UPS = 5;
export const VM_START_WINDOW = Duration.hours(1);

export const vmStartRefusal = Effect.fn("vmStartRefusal")(function* (input: {
  readonly limits: VmTaskLimits;
  /** The VM's threads. */
  readonly threads: ReadonlyArray<OrchestrationV2AppThread>;
  /** The thread of a follow-up, whose own task takes no second place. */
  readonly followUpIn?: ThreadId;
}) {
  const { limits, threads, followUpIn } = input;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  if (followUpIn !== undefined) {
    const { runs } = yield* projections.getThreadRecords(followUpIn, ["runs"], {
      runStatuses: ["queued"],
    });
    if (runs.length >= MAX_QUEUED_FOLLOW_UPS) {
      return { reason: "queue" as const, limit: MAX_QUEUED_FOLLOW_UPS };
    }
  }
  const { working, started } = yield* projections.getDelegationLoad({
    parentThreadIds: threads.map(({ id }) => id),
    childThreadIds: threads.flatMap((member) => (member.vmId === undefined ? [] : [member.id])),
    since: DateTime.subtractDuration(yield* DateTime.now, VM_START_WINDOW),
  });
  const others = working.filter((task) => task.childThreadId !== followUpIn);
  if (others.length >= limits.running) {
    return {
      reason: "running" as const,
      limit: limits.running,
      parentThreadIds: others.map(({ parentThreadId }) => parentThreadId),
    };
  }
  return started >= limits.startsPerHour
    ? { reason: "rate" as const, limit: limits.startsPerHour }
    : undefined;
});

/** Whether a steer from the VM's own agents may become a turn, now that it can't join one. */
export const lateSteerFits = Effect.fn("lateSteerFits")(function* (
  thread: OrchestrationV2AppThread,
  senderThreadId: ThreadId | undefined,
) {
  if (thread.isolation !== "vm" || senderThreadId === undefined) return true;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sender = yield* projections.findThread(senderThreadId);
  if (sender?.isolation !== "vm" || threadVmId(sender) !== threadVmId(thread)) return true;
  const refusal = yield* vmStartRefusal({
    limits: vmTaskLimits(yield* settings.getSettings, thread.projectId),
    threads: yield* vmMembers(threadVmId(thread)),
    followUpIn: thread.id,
  });
  return refusal === undefined;
});
