import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  AuthSourceControlWriteScope,
  type ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { Headers } from "effect/http";
import { RpcMessage, RpcServer } from "effect/rpc";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import { layerConfigSources, layerUnusedConfigRpcServices } from "./ws.test.ts";
import { layerWsRpc, WS_RPC_SERVER_OPTIONS, withLateConfigDiscovery } from "./ws.ts";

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

it.effect("refuses previews for a VM thread", () =>
  Effect.gen(function* () {
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const touched: Array<string> = [];
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ isolation: "vm" } as never),
      }),
      Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      Layer.mock(PreviewManager.PreviewManager)({
        open: () => Effect.sync(() => touched.push("preview")).pipe(Effect.as({} as never)),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: () => Effect.die("unused"),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("vm-host-features"),
            subject: "vm-host-features",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope, AuthPreviewOperateScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(
            RpcAuthorization.layer([AuthSourceControlWriteScope, AuthPreviewOperateScope]),
          ),
        ),
      ),
    );
    const refusal = Effect.map(Queue.take(exits), (exit) =>
      Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Error).message : "succeeded",
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("preview"),
      tag: WS_METHODS.previewOpen,
      payload: { threadId: ThreadId.make("thread:vm"), url: "http://localhost:5173" },
      headers: Headers.empty,
    });
    assert.include(yield* refusal, "not available in VM threads");
    assert.deepEqual(touched, []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("streams a thread's VM state and deletes its VM through the thread service", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:vm");
    const runtime = yield* VmRuntime;
    const states = yield* Queue.unbounded<string>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.succeed(VmRuntime, runtime),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        deleteVm: (id) => runtime.delete(id).pipe(Effect.orDie),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (state) => Queue.offer(states, (state as { readonly status: string }).status),
              { discard: true },
            )
          : response._tag === "Exit"
            ? Queue.offer(exits, response.exit)
            : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("vm-state"),
            subject: "vm-state",
            method: "browser-session-cookie",
            scopes,
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      ),
    );
    const subscription = RpcMessage.RequestId("vm-state");
    const next = Queue.take(states).pipe(
      Effect.tap(() => server.write(0, { _tag: "Ack", requestId: subscription })),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: subscription,
      tag: WS_METHODS.subscribeVmState,
      payload: { threadId },
      headers: Headers.empty,
    });
    assert.equal(yield* next, "absent");
    yield* runtime.ensure(threadId);
    assert.equal(yield* next, "running");
    yield* runtime.stop(threadId);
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
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
        VmRuntimeFake.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);
