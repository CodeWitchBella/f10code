import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

type SystemNotice = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>;

export const writeTurnItem = Effect.fn("vm.writeTurnItem")(function* (
  item: OrchestrationV2TurnItem,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId: item.threadId }),
        type: "turn-item.updated",
        threadId: item.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        occurredAt: item.updatedAt,
        payload: item,
      },
    ],
  });
});

/** A warning (or what `level` says) about the thread's VM, in its active run, or after the last one. */
export const writeVmNotice = Effect.fn("vm.writeNotice")(function* (
  threadId: ThreadId,
  notice: { readonly id: TurnItemId; readonly title: string; readonly message: string } & Pick<
    SystemNotice,
    "vmSetupMissing" | "vmWorktreeKept" | "vmFreshStart"
  > & { readonly level?: SystemNotice["level"] },
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const shell = yield* projections.getThreadShell(threadId);
  if (shell === null) return;
  const now = yield* DateTime.now;
  yield* writeTurnItem({
    level: "warning",
    ...notice,
    threadId,
    // Without a run it would sort above the whole thread.
    runId: shell.activeRunId ?? shell.latestRunId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    // EventSink allocates the real position.
    ordinal: 0,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "system_notice",
  });
});
