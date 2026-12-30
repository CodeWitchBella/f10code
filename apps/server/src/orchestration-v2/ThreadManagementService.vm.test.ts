import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { VmId } from "@t3tools/contracts/vm";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { SandboxMode } from "../sandboxMode.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** The real services over an in-memory database; `actions` and `dispatched` record what ran. */
const makeHarness = (options: { readonly sandboxed?: boolean } = {}) => {
  const actions: Array<string> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const act = (action: string) => Effect.sync(() => void actions.push(action));
  const layerDb = SqlitePersistence.layerMemory;
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-vm-test" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerObserved = Layer.mergeAll(
    Layer.effect(
      ProviderSessionManager.ProviderSessionManagerV2,
      Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (real) => ({
        ...real,
        release: (input: Parameters<typeof real.release>[0]) =>
          Effect.andThen(act("release"), real.release(input)),
      })),
    ),
    Layer.effect(
      Orchestrator.OrchestratorV2,
      Effect.map(Orchestrator.OrchestratorV2, (real) => ({
        ...real,
        dispatch: (command: OrchestrationV2ServerCommand) => {
          dispatched.push(command);
          return real.dispatch(command);
        },
      })),
    ),
  ).pipe(Layer.provideMerge(layerCore));
  const layer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerObserved),
    Layer.provide(
      Layer.succeed(VmRuntime, {
        ...VmRuntime.defaultValue(),
        delete: (id) => act(`delete ${id}`),
        stop: (id) => act(`stop ${id}`),
        removeSetup: act("remove"),
      }),
    ),
    Layer.provide(Layer.succeed(SandboxMode, options.sandboxed ?? false)),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
    Layer.provide(NodeCrypto.layer),
  );
  return { actions, dispatched, layer };
};

const seedVmThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
  yield* sink.write({
    events: [
      threadCreatedEvent(
        `event:${threadId}:thread`,
        makeThread(threadId, now, { isolation: "vm", ...overrides }),
        now,
      ),
      providerThreadUpdatedEvent(
        `event:${threadId}:provider-thread`,
        makeProviderThread(threadId, providerThreadId, now, {
          providerSessionId: ProviderSessionId.make(`provider-session:${threadId}`),
        }),
      ),
      runEvent(
        `event:${threadId}:run`,
        "run.created",
        makeRun(threadId, RunId.make(`run:${threadId}`), now, { status, providerThreadId }),
        now,
      ),
    ],
  });
});

it.effect.each([
  { action: "delete", status: "running", acted: [] },
  { action: "delete", status: "completed", acted: ["release", "delete thread:vm-action"] },
  { action: "stop", status: "running", acted: [] },
  { action: "stop", status: "completed", acted: ["stop thread:vm-action"] },
] as const)(
  "VM $action with a $status run acts only once the runs ended",
  ({ action, status, acted }) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threadId = ThreadId.make("thread:vm-action");
      yield* seedVmThread(threadId, status);
      const service = yield* ThreadManagementService.ThreadManagementService;
      const run: Effect.Effect<void, { readonly _tag: string }> =
        action === "delete" ? service.deleteVm(threadId) : service.stopVm(threadId);
      const outcome = yield* run.pipe(
        Effect.as("acted"),
        Effect.catch((error) => Effect.succeed(error._tag)),
      );
      expect(harness.actions).toEqual(acted);
      // The thread stays as it was, the next message boots or recreates the VM, and a deleted
      // disk takes the thread's checkpoints with it.
      expect(harness.dispatched.map((command) => command.type)).toEqual(
        action === "delete" && acted.length > 0 ? ["checkpoint.discard"] : [],
      );
      expect(outcome).toBe(status === "running" ? "ThreadVmRunActiveError" : "acted");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("Delete VM waits for every thread in the VM, then takes all their checkpoints", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const first = ThreadId.make("thread:vm-first");
    const second = ThreadId.make("thread:vm-second");
    const busy = ThreadId.make("thread:vm-busy");
    yield* seedVmThread(first, "completed");
    yield* seedVmThread(second, "completed", { vmId: VmId.make(first) });
    const service = yield* ThreadManagementService.ThreadManagementService;
    yield* service.deleteVm(second);
    expect(harness.actions).toEqual(["release", "release", `delete ${first}`]);
    expect(harness.dispatched).toEqual(
      [first, second].map((threadId) =>
        expect.objectContaining({ type: "checkpoint.discard", threadId }),
      ),
    );

    yield* seedVmThread(busy, "running", { vmId: VmId.make(first) });
    const refused = { _tag: "ThreadVmRunActiveError", otherThread: true };
    expect(yield* Effect.flip(service.deleteVm(first))).toMatchObject(refused);
    expect(yield* Effect.flip(service.stopVm(first))).toMatchObject(refused);
    // Archiving one thread leaves the VM to the others.
    yield* service.stopArchivedVm(first);
    expect(harness.actions).toHaveLength(3);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { where: "on a host server", sandboxed: false, status: "completed", acted: [] },
  { where: "while a VM thread runs a turn", sandboxed: true, status: "running", acted: [] },
  {
    where: "with every VM thread idle",
    sandboxed: true,
    status: "completed",
    acted: ["release", "remove"],
  },
] as const)("Remove VM setup $where", ({ sandboxed, status, acted }) => {
  const harness = makeHarness({ sandboxed });
  return Effect.gen(function* () {
    const threadId = ThreadId.make("thread:vm-remove-setup");
    // Archived VM threads count too, not only VMs that ran this time.
    yield* seedVmThread(threadId, status, { archivedAt: yield* DateTime.now });
    const service = yield* ThreadManagementService.ThreadManagementService;
    const outcome = yield* service.removeVmSetup().pipe(
      Effect.as("removed"),
      Effect.catch((error) => Effect.succeed(error.detail)),
    );
    expect(harness.actions).toEqual(acted);
    expect(harness.dispatched).toEqual(
      acted.length === 0 ? [] : [expect.objectContaining({ type: "checkpoint.discard", threadId })],
    );
    if (status === "running") expect(outcome).toContain("Stop running turns first");
    if (acted.length > 0) expect(outcome).toBe("removed");
  }).pipe(Effect.provide(harness.layer));
});
