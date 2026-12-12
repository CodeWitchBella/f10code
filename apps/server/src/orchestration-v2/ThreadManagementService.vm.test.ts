import { expect, it } from "@effect/vitest";
import { type OrchestrationV2ThreadProjection, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { VmRuntime } from "@t3tools/vm-firecracker/runtime";

import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

it.effect.each([
  { action: "delete", status: "running", acted: [] },
  { action: "delete", status: "completed", acted: ["release", "delete"] },
  { action: "stop", status: "running", acted: [] },
  { action: "stop", status: "completed", acted: ["stop"] },
] as const)(
  "VM $action with a $status run acts only once the runs ended",
  ({ action, status, acted }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:thread-management:vm-action");
      const actions: Array<string> = [];
      const dispatched: Array<unknown> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            release: () => Effect.sync(() => void actions.push("release")),
          }),
        ),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, deletedAt: null, isolation: "vm" },
                runs: [{ id: RunId.make("run:delete-vm"), ordinal: 1, status }],
                providerThreads: [{ providerSessionId: "provider-session:delete-vm" }],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(VmRuntime, {
            ...VmRuntime.defaultValue(),
            delete: (id) =>
              Effect.sync(() => {
                if (id === threadId) actions.push("delete");
              }),
            stop: (id) =>
              Effect.sync(() => {
                if (id === threadId) actions.push("stop");
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const outcome = yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        const run: Effect.Effect<void, { readonly _tag: string }> =
          action === "delete" ? service.deleteVm(threadId) : service.stopVm(threadId);
        return yield* run.pipe(
          Effect.as("acted"),
          Effect.catch((error) => Effect.succeed(error._tag)),
        );
      }).pipe(Effect.provide(layerTest));
      expect(actions).toEqual(acted);
      // The thread stays as it was, the next message boots or recreates the VM, and a deleted
      // disk takes the thread's checkpoints with it.
      expect(dispatched.map((command) => (command as { type: string }).type)).toEqual(
        actions.includes("delete") ? ["checkpoint.discard"] : [],
      );
      expect(outcome).toBe(status === "running" ? "ThreadVmRunActiveError" : "acted");
    }),
);
