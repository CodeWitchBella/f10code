import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  emptyState,
  layerTest,
  makeThreadCreatedEvent,
  modelSelection,
  runtimePolicy,
} from "./ProviderSessionManager.test.ts";

const layerMcpGateway = McpGateway.layer.pipe(
  Layer.provide(McpClientOAuth.layer),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-mcp-gateway-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("ProviderSessionManagerV2 lets an idle session sleep instead of releasing it", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const sleeps = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread-provider-session-manager-sleeps");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(yield* Ref.get(sleeps), 1);
      assert.isTrue(yield* manager.isLive(providerSessionId));
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 1_000, sleep: Ref.update(sleeps, (count) => count + 1) }),
      ),
    );
  }),
);

it.effect.each([
  { thread: "host", vm: false, preview: true, staleCredential: false },
  { thread: "vm", vm: true, preview: false, staleCredential: false },
  // Issued before the marker existed: the reuse check replaces it.
  { thread: "vm", vm: true, preview: false, staleCredential: true },
  // A thread that can't be read gets a VM thread's credential.
  { thread: "unreadable", vm: true, preview: false, staleCredential: false },
] as const)(
  "ProviderSessionManagerV2 marks MCP credentials of VM threads ($thread, stale $staleCredential)",
  ({ thread, vm, preview, staleCredential }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const gatewayRoutes: Array<ThreadId> = [];
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp-vm");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        if (thread !== "unreadable") {
          const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
          yield* eventSink.write({
            events: [
              thread === "vm"
                ? { ...created, payload: { ...created.payload, isolation: "vm" as const } }
                : created,
            ],
          });
        }
        const stale = staleCredential
          ? yield* registry.issue({ threadId, providerInstanceId: modelSelection.instanceId })
          : undefined;
        if (stale !== undefined) yield* mcpSessions.set(stale.config);
        yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.ignore);

        const captured = (yield* Ref.get(mcpConfigs))[0];
        const resolved = yield* registry.resolve(
          captured!.authorizationHeader.replace(/^Bearer\s+/, ""),
        );
        assert.equal(resolved?.thread.vm, vm);
        assert.equal(resolved?.capabilities.has("preview"), preview);
        // The guest never gets relays to the user's own MCP servers.
        assert.deepStrictEqual(gatewayRoutes, vm ? [] : [threadId]);
        if (stale !== undefined) {
          assert.notEqual(captured?.authorizationHeader, stale.config.authorizationHeader);
          assert.isUndefined(
            yield* registry.resolve(stale.config.authorizationHeader.replace(/^Bearer\s+/, "")),
          );
        }
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs }).pipe(
            Layer.provide(
              Layer.effect(
                McpGateway.McpGateway,
                Effect.map(McpGateway.McpGateway, (real) => ({
                  ...real,
                  route: (input) =>
                    Effect.suspend(() => {
                      gatewayRoutes.push(input.threadId);
                      return real.route(input);
                    }),
                })),
              ).pipe(Layer.provide(layerMcpGateway)),
            ),
          ),
        ),
      );
    }),
);

it.effect("opens a VM thread's session without looking for its guest folder on the host", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-vm-workspace");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: { ...runtimePolicy, cwd: "/t3-vm-guest-only/workspace", isolation: "vm" },
      });
      assert.equal((yield* Ref.get(state)).openCount, 1);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: a server allowed after the thread's session opened never reached the thread.
it.effect("gives a VM thread's open session the MCP servers allowed since, and no others", () => {
  const server = (vmThreads: boolean) => ({
    transport: { type: "stdio" as const, command: "true", args: ["${VM_MCP_TOKEN}"], env: [] },
    enabled: true,
    vmThreads,
  });
  // Test settings report no changes of their own; an update here returns once its change was read.
  const layerSettings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const changes = yield* Queue.unbounded<{
        readonly settings: ServerSettingsValue;
        readonly read: Deferred.Deferred<void>;
      }>();
      return {
        ...settings,
        updateSettings: (patch) =>
          settings.updateSettings(patch).pipe(
            Effect.tap(
              Effect.fnUntraced(function* (updated) {
                const read = yield* Deferred.make<void>();
                yield* Queue.offer(changes, { settings: updated, read });
                yield* Deferred.await(read);
              }),
            ),
          ),
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(
            Stream.flatMap(({ settings: updated, read }) =>
              Stream.make(updated).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(read, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      };
    }),
  ).pipe(
    Layer.provide(
      ServerSettings.layerTest({
        mcpServers: { allowed: server(false), later: server(false), refused: server(false) },
      }),
    ),
  );
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    // A login shell whose token is new on every read, until it breaks.
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-mcp-shell-" });
    const shell = `${home}/sh`;
    yield* fileSystem.writeFileString(
      shell,
      `#!/bin/sh
echo >> "${home}/reads"
[ -e "${home}/broken" ] && exit 1
VM_MCP_TOKEN="token-$(wc -l < "${home}/reads" | tr -d ' ')" exec /bin/sh -c "$2"
`,
    );
    yield* fileSystem.chmod(shell, 0o755);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-vm-mcp-allowed-later");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const created = yield* makeThreadCreatedEvent({
        idAllocator,
        threadId,
        now: yield* DateTime.now,
      });
      yield* eventSink.write({
        events: [{ ...created, payload: { ...created.payload, isolation: "vm" as const } }],
      });
      const serversOnNextTurn = Effect.gen(function* () {
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: "/workspace", isolation: "vm" },
        });
        return (yield* mcpSessions.read(threadId))?.tools?.servers.map(({ name, transport }) =>
          transport.type === "stdio" ? `${name} ${transport.args.join()}` : name,
        );
      });
      assert.deepEqual(yield* serversOnNextTurn, []);
      const authorization = (yield* mcpSessions.read(threadId))?.authorizationHeader;
      yield* settings.updateSettings({ mcpServers: { allowed: server(true) } });
      assert.deepEqual(yield* serversOnNextTurn, ["allowed token-2"]);
      assert.deepEqual(yield* serversOnNextTurn, ["allowed token-2"]);
      // A shell that fails costs only the server it was read for, until it works again.
      yield* fileSystem.writeFileString(`${home}/broken`, "");
      yield* settings.updateSettings({ mcpServers: { later: server(true) } });
      assert.deepEqual(yield* serversOnNextTurn, ["allowed token-2"]);
      yield* fileSystem.remove(`${home}/broken`);
      assert.deepEqual(yield* serversOnNextTurn, ["allowed token-2", "later token-4"]);
      // Off and on again reads its variables anew, though no turn ran in between.
      yield* settings.updateSettings({ mcpServers: { later: server(false) } });
      yield* settings.updateSettings({ mcpServers: { later: server(true) } });
      assert.deepEqual(yield* serversOnNextTurn, ["allowed token-2", "later token-5"]);
      yield* settings.updateSettings({ mcpServers: { later: server(false) } });
      yield* settings.updateSettings({ mcpServers: { allowed: server(false) } });
      assert.deepEqual(yield* serversOnNextTurn, []);
      assert.equal((yield* mcpSessions.read(threadId))?.authorizationHeader, authorization);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        SHELL: shell,
      }),
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, serverSettingsLayer: layerSettings }).pipe(
          Layer.provideMerge(layerSettings),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
});
