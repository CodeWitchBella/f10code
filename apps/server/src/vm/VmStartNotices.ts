import { type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  VmRuntime,
  type VmFreshStarted,
  type VmSetupRemake,
} from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { writeTurnItem, writeVmNotice } from "./threadNotice.ts";
import { vmMembers } from "./VmMembers.ts";

/**
 * A `system_notice` for each start of an existing VM without its project's setup: in the active
 * run, or after the last one when a terminal, say, started it. A later boot that has the setup
 * marks the thread's notices so.
 */
const reportSetupRemakes = Effect.fn("VmStartNotices.reportSetupRemakes")(function* (
  remakes: Stream.Stream<VmSetupRemake>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const report = Effect.fn("VmStartNotices.reportSetupRemake")(
    function* (threadId: ThreadId, missing: VmSetupRemake["missing"]) {
      if (missing === undefined) {
        const now = yield* DateTime.now;
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
        for (const item of turnItems) {
          if (item.type !== "system_notice" || item.vmSetupMissing === undefined) continue;
          if (item.vmSetupMissing.madeLater === true) continue;
          yield* writeTurnItem({
            ...item,
            level: "info",
            updatedAt: now,
            vmSetupMissing: { ...item.vmSetupMissing, madeLater: true },
          });
        }
        return;
      }
      yield* writeVmNotice(threadId, {
        id: TurnItemId.make(`turn-item:vm-setup:${yield* ids.allocate.event({ threadId })}`),
        title: "VM started without its setup",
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

/**
 * A `system_notice` for each start of a VM that lost what ran in it, placed like the others. Not a
 * warning: nothing is left to do about it.
 */
const reportFreshStarts = Effect.fn("VmStartNotices.reportFreshStarts")(function* (
  starts: Stream.Stream<VmFreshStarted>,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;

  const report = Effect.fn("VmStartNotices.reportFreshStart")(
    function* (threadId: ThreadId, cause: VmFreshStarted["cause"]) {
      yield* writeVmNotice(threadId, {
        id: TurnItemId.make(`turn-item:vm-fresh:${yield* ids.allocate.event({ threadId })}`),
        title: "VM started fresh",
        message:
          cause === "update"
            ? "The VM started fresh after an update. What was running in it has ended."
            : "The VM started fresh instead of resuming. What was running in it has ended.",
        level: "info",
        vmFreshStart: { cause },
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record a fresh start of a VM", { cause }),
    ),
  );

  yield* starts.pipe(
    Stream.runForEach(({ vmId, cause }) =>
      vmMembers(vmId).pipe(
        Effect.flatMap((threads) =>
          Effect.forEach(
            threads.filter(({ archivedAt }) => archivedAt === null),
            ({ id }) => report(id, cause),
            { discard: true },
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not record a fresh start of a VM", { cause }),
        ),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtime = yield* VmRuntime;
    yield* forkParked(reportSetupRemakes(runtime.setupRemakes));
    yield* forkParked(reportFreshStarts(runtime.freshStarts));
  }),
);
