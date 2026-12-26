import { type OrchestrationV2TurnItem, type ThreadId, TurnItemId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { VmRuntime, type VmSetupRemake } from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { vmMembers } from "./VmMembers.ts";

/**
 * A `system_notice` for each start of an existing VM without its project's setup: in the active
 * run, or after the last one when a terminal, say, started it. A later boot that has the setup
 * marks the thread's notices so.
 */
const reportSetupRemakes = Effect.fn("VmSetupNotices.reportSetupRemakes")(function* (
  remakes: Stream.Stream<VmSetupRemake>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const write = Effect.fnUntraced(function* (item: OrchestrationV2TurnItem) {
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

  const report = Effect.fn("VmSetupNotices.reportSetupRemake")(
    function* (threadId: ThreadId, missing: VmSetupRemake["missing"]) {
      const now = yield* DateTime.now;
      if (missing === undefined) {
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
        for (const item of turnItems) {
          if (item.type !== "system_notice" || item.vmSetupMissing === undefined) continue;
          if (item.vmSetupMissing.madeLater === true) continue;
          yield* write({
            ...item,
            level: "info",
            updatedAt: now,
            vmSetupMissing: { ...item.vmSetupMissing, madeLater: true },
          });
        }
        return;
      }
      const shell = yield* projections.getThreadShell(threadId);
      if (shell === null) return;
      yield* write({
        id: TurnItemId.make(`turn-item:vm-setup:${yield* ids.allocate.event({ threadId })}`),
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
        title: "VM started without its setup",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "system_notice",
        level: "warning",
        message: `The VM started without the project's setup (${missing.reason}).`,
        vmSetupMissing: missing,
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record a VM start without its setup", { cause }),
    ),
  );

  yield* remakes.pipe(
    Stream.runForEach(({ vmId, missing }) =>
      vmMembers(vmId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.flatMap((threads) =>
          Effect.forEach(threads, ({ id }) => report(id, missing), { discard: true }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not record a VM start without its setup", { cause }),
        ),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtime = yield* VmRuntime;
    yield* forkParked(reportSetupRemakes(runtime.setupRemakes));
  }),
);
