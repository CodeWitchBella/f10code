import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { type VmNetworkAllowlistEntry, VmId, type VmState } from "@t3tools/contracts/vm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Headers from "effect/http/Headers";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";

import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../testkit/PersistenceFixtures.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerConfigService from "./config.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import { EventSinkV2 } from "./orchestration-v2/EventSink.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import * as VmAccess from "./vm/VmAccess.ts";
import * as VmNetworkProxy from "./vm/VmNetworkProxy.ts";
import * as VmTaskAccess from "./vm/VmTaskAccess.ts";
import * as VmTaskRaises from "./vm/VmTaskRaises.ts";
import {
  layerVmWsRpc,
  VmWsRpcGroup,
  WS_RPC_SERVER_OPTIONS,
  withLateConfigDiscovery,
} from "./ws.ts";

const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({ availableEditors: [], settings: {}, ...fields }) as unknown as ServerConfig;

it.effect("resends the config when VM availability changes after a settings change", () =>
  Effect.gen(function* () {
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ vmAvailability: { available: false, reason: "rootfs-missing" } }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      },
      { resolveTargets: () => Effect.succeed([]) },
      { resolve: () => Effect.succeed([]) },
      Effect.succeed("Box"),
      Effect.succeedNone,
      {
        vmAvailability: Stream.make(
          { available: false, reason: "rootfs-missing" } as const,
          { available: true } as const,
          { available: true } as const,
        ),
      },
    ).pipe(Stream.runCollect);

    assert.deepEqual(
      Array.from(events).map((event) =>
        event.type === "snapshot" ? event.config.vmAvailability : event.type,
      ),
      [{ available: true }],
    );
  }),
);

it.effect("a search that finds no editors still tells the client it is over", () =>
  Effect.gen(function* () {
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ availableEditorsPending: true }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      },
      { resolveTargets: () => Effect.succeed([]) },
      { resolve: () => Effect.succeed([]) },
      Effect.succeed("Box"),
      Effect.succeedNone,
      { discoveryDeltas: true },
    ).pipe(Stream.runCollect);
    assert.deepEqual(events, [
      { version: 1, type: "discoveryUpdated", payload: { availableEditors: [] } },
    ]);
  }),
);

const PREVIEW_BLOCKED = [{ hostname: "npm.example.com", allow: ["npm.example.com"] }];

const layerNetworkProxy = Layer.effect(
  VmNetworkProxy.VmNetworkProxy,
  Effect.map(VmNetworkProxy.VmNetworkProxy, (proxy) => ({
    ...proxy,
    previewBlocked: () => Stream.succeed(PREVIEW_BLOCKED),
  })),
).pipe(
  Layer.provide(VmNetworkProxy.layer),
  Layer.provide(ServerConfigService.layerTest(process.cwd(), { prefix: "t3-ws-vm-proxy-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("streams a thread's VM state, who shares it included, and deletes its VM", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:vm");
    const runtime = yield* VmRuntime;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const states = yield* Queue.unbounded<VmState>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const server = yield* RpcServer.makeNoSerialization(VmWsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (state) => Queue.offer(states, state as VmState), {
              discard: true,
            })
          : response._tag === "Exit"
            ? Queue.offer(exits, response.exit)
            : Effect.void,
    }).pipe(
      Effect.provide(
        layerVmWsRpc.pipe(
          Layer.provide(
            Layer.succeed(ThreadManagement.ThreadManagementService, {
              ...threads,
              deleteVm: (id) => runtime.delete(VmId.make(id)).pipe(Effect.orDie),
            }),
          ),
          Layer.merge(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
          Layer.merge(
            RpcInstrumentation.makeRpcInstrumentationLayer({
              userAgent: undefined,
              surface: undefined,
            }),
          ),
        ),
      ),
    );
    const subscription = RpcMessage.RequestId("vm-state");
    const nextState = Queue.take(states).pipe(
      Effect.tap(() => server.write(0, { _tag: "Ack", requestId: subscription })),
    );
    const next = Effect.map(nextState, ({ status }) => status);
    yield* server.write(0, {
      _tag: "Request",
      id: subscription,
      tag: WS_METHODS.subscribeVmState,
      payload: { threadId },
      headers: Headers.empty,
    });
    assert.equal(yield* next, "absent");
    yield* runtime.ensure(VmId.make(threadId));
    assert.equal(yield* next, "running");
    yield* runtime.stop(VmId.make(threadId));
    assert.equal(yield* next, "stopped");
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("delete-vm"),
      tag: WS_METHODS.threadsDeleteVm,
      payload: { threadId },
      headers: Headers.empty,
    });
    assert.isTrue(Exit.isSuccess(yield* Queue.take(exits)));
    assert.equal(yield* next, "absent");

    const at = yield* DateTime.now;
    const events = yield* EventSinkV2;
    const child = ThreadId.make("thread:child");
    yield* events.write({
      events: [
        threadCreatedEvent("vm-created", makeThread(threadId, at, { isolation: "vm" })),
        threadCreatedEvent(
          "child-created",
          makeThread(child, at, { isolation: "vm", vmId: VmId.make(threadId) }),
        ),
      ],
    });
    const shared = yield* nextState;
    assert.equal(shared.shared, "folder");
    const settings = yield* ServerSettingsService;
    const allow = (vmNetworkAllowlist: ReadonlyArray<VmNetworkAllowlistEntry>) =>
      settings.updateSettings({ vmNetworkAllowlist });
    yield* allow(["api.example.com"]);
    // The new thread's defaults can come first.
    const allowed = yield* nextState.pipe(
      Effect.repeat({ until: (state) => state.allowlist?.length === 1 }),
    );
    assert.deepEqual(allowed.allowlist, ["api.example.com"]);
    yield* allow(["api.example.com", { host: "npm.example.com" }]);
    const both = yield* nextState;
    assert.deepEqual(both.allowlist, ["api.example.com", "npm.example.com"]);
    assert.deepEqual(both.previewBlocked, PREVIEW_BLOCKED);
    yield* allow([]);
    assert.deepEqual((yield* nextState).allowlist, []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        VmAccess.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-vm-" }))),
        layerNetworkProxy,
        VmRuntimeFake.layer().pipe(Layer.provide(NodeServices.layer)),
        Layer.succeed(SourceControlDiscovery.SourceControlDiscovery, {
          discover: Effect.die("no VM opens in an editor here"),
        }),
        Layer.succeed(VmTaskAccess.VmTaskAccess, { changing: (change) => change }),
        VmTaskRaises.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
  ),
);
