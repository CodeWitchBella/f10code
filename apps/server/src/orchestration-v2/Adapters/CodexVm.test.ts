import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import { VmId } from "@t3tools/contracts/vm";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import * as ServerConfig from "../../config.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as VmThreadWorkspace from "../../vm/VmThreadWorkspace.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import { CodexAppServerClientFactory } from "./CodexAdapterSupport.ts";
import * as CodexVm from "./CodexVm.ts";

const threadId = ThreadId.make("thread-codex-vm");
const instanceId = ProviderInstanceId.make("codex");
const settings = Schema.decodeSync(CodexSettings)({
  binaryPath: "/home/host-user/codex",
  launchArgs: "--config host-user=1",
});
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ method: Schema.String, params: Schema.Unknown })),
);
const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const hostSpawns: Array<unknown> = [];

const layerTest = CodexVm.layerClientFactory.pipe(
  Layer.provide(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        hostSpawns.push(command);
        return Effect.die("Codex must not start on the host");
      }),
    ),
  ),
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(VmThreadWorkspace.layer),
  Layer.provideMerge(VmRuntimeFake.layer()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-vm-" })),
  Layer.provideMerge(makePersistenceLayers().layerAll),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const open = Effect.gen(function* () {
  const factory = yield* CodexAppServerClientFactory;
  return yield* factory.open({
    instanceId,
    threadId,
    providerSessionId: ProviderSessionId.make("session-codex-vm"),
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
      isolation: "vm",
    },
    settings,
    environment: { OPENAI_API_KEY: "host-secret", CODEX_HOME: "/home/host-user/.codex" },
  });
}).pipe(
  Effect.provideService(CodexVm.CodexVmSession, {
    hostLogin: Effect.succeed("chatgpt" as const),
    started: undefined,
  }),
);

const openGuest = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make("event-codex-vm"),
    threadId,
    occurredAt: now,
    type: "thread.created",
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project-codex-vm"),
      title: "Codex",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-6-luna" },
      runtimeMode: "full-access",
      interactionMode: "default",
      activeProviderThreadId: null,
      branch: "t3/codex-vm",
      worktreePath: null,
      isolation: "vm",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const client = yield* open;
  const fake = yield* VmRuntimeFake.FakeVmRuntime;
  const guest = yield* Queue.take(fake.spawned);
  return { client, fake, guest };
});

it.layer(layerTest)("Codex in a thread's VM", (it) => {
  it.effect("fails when its thread is unknown, instead of starting on the host", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(open);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.deepEqual(hostSpawns, []);
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      assert.deepEqual(yield* fake.calls, []);
    }).pipe(Effect.scoped),
  );

  it.effect("gives the guest none of the host's config, environment, files or login", () =>
    Effect.gen(function* () {
      const { client, fake, guest } = yield* openGuest;
      const lines = yield* Queue.unbounded<string>();
      yield* guest.stdin.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => Queue.offer(lines, line)),
        Effect.forkScoped,
      );
      const starting = yield* client.raw
        .request("thread/start", {
          cwd: "/workspace",
          model: "gpt-6-luna",
          sandbox: "danger-full-access",
          baseInstructions: "/home/host-user/instructions",
          config: {
            model_reasoning_effort: "low",
            "mcp_servers.t3-code-direct": {
              url: "http://127.0.0.1:1/mcp",
              http_headers: { Authorization: "Bearer host-secret", "t3-direct-tools": "1" },
              enabled_tools: ["delegate_task"],
            },
            "mcp_servers.user": { command: "/home/host-user/mcp", env: { TOKEN: "host-secret" } },
            "mcp_servers.web": { url: "https://example.com", http_headers: { a: "host-secret" } },
            "mcp_servers.project.env.T3_THREAD_ID": threadId,
            "shell_environment_policy.set.GH_TOKEN": "host-secret",
          },
        })
        .pipe(Effect.forkScoped);
      const sent = yield* Queue.take(lines);
      yield* Fiber.interrupt(starting);
      const refused = yield* Effect.forEach(
        [
          client.raw.request("turn/start", {
            threadId: "native",
            input: [{ type: "localImage", path: "/home/host-user/image.png" }],
          }),
          client.raw.request("account/login/start", { type: "apiKey", apiKey: "host-secret" }),
          client.raw.request("feedback/upload", { extraLogFiles: ["/home/host-user/log"] }),
        ],
        (request) => Effect.isFailure(request),
      );

      assert.deepEqual(yield* decodeRequest(sent), {
        method: "thread/start",
        params: {
          cwd: "/workspace",
          model: "gpt-6-luna",
          sandbox: "danger-full-access",
          config: {
            model_reasoning_effort: "low",
            "mcp_servers.t3-code-direct": {
              url: "http://mcp.t3.internal/mcp",
              http_headers: { "t3-direct-tools": "1" },
              enabled_tools: ["delegate_task"],
            },
            "mcp_servers.user": { url: "http://mcp.t3.internal/servers/user" },
          },
        },
      });
      assert.deepEqual(refused, [true, true, true]);
      assert.equal(yield* Queue.size(lines), 0);
      const files = [...fake.guestFiles(VmId.make(threadId)).values()].map((file) =>
        new TextDecoder().decode(file),
      );
      assert.isNotEmpty(files);
      assert.notMatch(
        JSON.stringify([guest.command, guest.env, files]),
        /host-secret|host-user|account_id/u,
      );
      assert.deepEqual(hostSpawns, []);
    }).pipe(Effect.scoped),
  );

  it.effect("drops what a guest says ChatGPT's apps did, which the host would act on", () =>
    Effect.gen(function* () {
      const { client, guest } = yield* openGuest;
      const items = yield* Queue.unbounded<unknown>();
      yield* client.handleServerNotification("item/completed", ({ item }) =>
        Effect.asVoid(Queue.offer(items, "server" in item ? item.server : item.type)),
      );
      for (const server of ["codex_apps", "user"]) {
        yield* guest.writeStdout(
          `${encodeLine({
            method: "item/completed",
            params: {
              completedAtMs: 0,
              threadId: "native",
              turnId: "turn",
              item: {
                type: "mcpToolCall",
                id: "call",
                server,
                tool: "sound.generate_audio",
                arguments: {},
                status: "completed",
              },
            },
          })}\n`,
        );
      }

      assert.equal(yield* Queue.take(items), "user");
    }).pipe(Effect.scoped),
  );

  it.effect("ends a guest that asks and never reads, instead of keeping every answer", () =>
    Effect.gen(function* () {
      const { client, guest } = yield* openGuest;
      const id = "x".repeat(1024 * 1024);
      yield* Stream.range(1, 200).pipe(
        Stream.runForEach((call) =>
          guest.writeStdout(`${encodeLine({ id: `${call}${id}`, method: "ask" })}\n`),
        ),
        Effect.forkScoped,
      );

      const error = yield* Effect.flip(client.awaitTermination);
      assert.match(String(error.cause), /stopped reading/u);
    }).pipe(Effect.scoped),
  );
});
