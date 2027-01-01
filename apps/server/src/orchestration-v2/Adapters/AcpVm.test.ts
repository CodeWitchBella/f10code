import * as NodeModule from "node:module";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { vmGuestProxyEnv, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import * as ServerConfig from "../../config.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import * as VmThreadWorkspace from "../../vm/VmThreadWorkspace.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import { VmAcpCommands } from "../../vm/vmAcpAgents.ts";
import { withAcpVm } from "./AcpVm.ts";
import * as AcpVmRegistry from "./AcpVmRegistry.ts";
import { makeLoginToolCalls } from "./AcpVmLoginTools.ts";
import { openCodeRecipe } from "./AcpVmOpenCode.ts";
import { makeAcpVmWire } from "./AcpVmWire.ts";

/** In whatever only the host may have. None of it may be in a guest. */
const HOST_ONLY = /host-secret|host-user|Bearer/u;
const instanceId = ProviderInstanceId.make("acp-vm");
const settings = Schema.decodeSync(AcpRegistryDriver.configSchema)({
  source: "local",
  // The host has one too, so nothing but the driver keeps it from starting there.
  commandPath: "/bin/sh",
  commandArgs: ["--acp"],
});
const openCodeSettings = Schema.decodeSync(AcpRegistryDriver.configSchema)({
  source: "registry",
  agentId: "opencode",
});
const hostSpawns: Array<unknown> = [];
const hostReads: Array<string> = [];

const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeLine = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.optionalKey(Schema.String),
      params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      error: Schema.optionalKey(Schema.Struct({ code: Schema.Number })),
    }),
  ),
);
const decodeUnknownLine = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
type Received = Effect.Success<ReturnType<typeof decodeLine>>;

/** Runs the driver on a host that notes each file it opens and each program it starts. */
const onHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const recorded = new Proxy(fileSystem, {
      get: (target, key, receiver) => {
        const member: unknown = Reflect.get(target, key, receiver);
        if (!Predicate.isFunction(member)) return member;
        return (...args: ReadonlyArray<unknown>) => {
          if (typeof args[0] === "string") hostReads.push(args[0]);
          return member.apply(target, args);
        };
      },
    });
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, recorded),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          hostSpawns.push(command);
          return Effect.die("An ACP agent must not start on the host");
        }),
      ),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/home/host-user/bin",
        OPENAI_API_KEY: "host-secret",
      }),
    );
  });

const layerHost = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const host = yield* ProviderHost.ProviderHost;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    return ProviderHost.ProviderHost.of({
      ...host,
      paths: { ...host.paths, attachmentsDir },
      resolveAttachmentPath: ({ id }) => `${attachmentsDir}/${id}.png`,
    });
  }),
).pipe(Layer.provide(TestProviderHost.layer({ runBackgroundWork: true })));

const layerTest = Layer.mergeAll(
  AcpRegistryRuntimeCoordinator.layer,
  AcpVmRegistry.layer.pipe(Layer.provide(FetchHttpClient.layer)),
  Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
  McpProviderSessions.layer,
  VmThreadWorkspace.layer,
).pipe(
  Layer.provideMerge(layerHost),
  Layer.provideMerge(VmRuntimeFake.layer()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-acp-vm-" })),
  Layer.provideMerge(makePersistenceLayers().layerAll),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const createInstance = withAcpVm(AcpRegistryDriver)
  .create({
    instanceId,
    displayName: undefined,
    accentColor: undefined,
    enabled: true,
    environment: [{ name: "AGENT_KEY", value: "host-secret", sensitive: true }],
    config: settings,
  })
  .pipe(Effect.provideService(VmAcpCommands, true));

const createThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const now = yield* DateTime.now;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  yield* projections.apply({
    id: EventId.make(`event-${threadId}`),
    threadId,
    occurredAt: now,
    type: "thread.created",
    payload: {
      ...AdapterHarness.appThread({
        threadId,
        modelSelection: { instanceId, model: "default" },
        now,
        projectId: ProjectId.make("project-acp-vm"),
        runtimeMode: "full-access",
      }),
      branch: "t3/acp-vm",
      isolation: "vm",
    },
  });
  yield* mcpSessions.set({
    environmentId: EnvironmentId.make("environment"),
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: instanceId,
    endpoint: "http://host-user.local/mcp",
    authorizationHeader: "Bearer host-secret",
    browserToolsAvailable: true,
    tools: {
      servers: [
        {
          name: "command",
          transport: {
            type: "stdio",
            command: "/home/host-user/mcp",
            args: [],
            env: [{ name: "TOKEN", value: "host-secret", sensitive: true }],
          },
        },
        {
          name: "web",
          transport: {
            type: "http",
            url: "https://example.com/host-secret",
            headers: [{ name: "Authorization", value: "Bearer host-secret", sensitive: true }],
          },
        },
      ],
      disabledSkills: [],
      fingerprint: "tools",
    },
  });
});

type Say = (message: object) => Effect.Effect<void>;
/** What the agent does before it ends a turn. */
type OnPrompt = (say: Say) => Effect.Effect<void>;

/** Plays each agent that starts, and keeps all that it was given. */
const playAgents = Effect.fnUntraced(function* (onPrompt: OnPrompt = () => Effect.void) {
  const fake = yield* VmRuntimeFake.FakeVmRuntime;
  const received: Array<Received> = [];
  const started: Array<VmRuntimeFake.FakeVmProcess> = [];
  const play = (guest: VmRuntimeFake.FakeVmProcess) => {
    const say: Say = (message) =>
      guest.writeStdout(`${encodeLine({ jsonrpc: "2.0", ...message })}\n`);
    const results: Record<string, object> = {
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "Agent", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true },
        },
        authMethods: [{ id: "login", name: "Sign in", type: "terminal" }],
      },
      "session/new": { sessionId: "native" },
      "session/load": {},
      "session/prompt": { stopReason: "end_turn" },
    };
    return guest.stdin.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect((line) => decodeLine(line)),
      Stream.runForEach((message) =>
        Effect.gen(function* () {
          received.push(message);
          const { id, method } = message;
          if (id === undefined || method === undefined) return;
          if (method === "session/prompt") yield* onPrompt(say);
          yield* say({ id, result: results[method] ?? {} });
        }),
      ),
    );
  };
  yield* Stream.fromQueue(fake.spawned).pipe(
    Stream.runForEach((guest) => {
      started.push(guest);
      return Effect.forkScoped(play(guest));
    }),
    Effect.forkScoped,
  );
  return { fake, received, started };
});

const openThread = Effect.fnUntraced(function* (
  adapter: Parameters<typeof AdapterHarness.open>[0],
  threadId: ThreadId,
  initialNativeThreadId?: string,
) {
  return yield* AdapterHarness.open(adapter, {
    threadId,
    ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
    providerSessionId: ProviderSessionId.make(`session-${threadId}`),
    modelSelection: { instanceId, model: "default" },
    runtimePolicy: {
      runtimeMode: "full-access",
      cwd: "/workspace",
      isolation: "vm",
    },
  });
});

it.layer(layerTest)("ACP agents in a thread's VM", (it) => {
  // The rebase's check on upstream's ACP code: it must stay whole when that code gets a new way to
  // start an agent, to read a file or to tell the agent about the host.
  it.effect("uses nothing of the host to run, resume, probe or sign in", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-acp-vm");
      const fileSystem = yield* FileSystem.FileSystem;
      const { attachmentsDir, baseDir } = yield* ServerConfig.ServerConfig;
      const { paths } = yield* ProviderHost.ProviderHost;
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(`${attachmentsDir}/picture.png`, "picture");
      const { fake, received, started } = yield* playAgents((say) =>
        Effect.forEach(
          [
            { method: "fs/read_text_file", params: { path: "/home/host-user/file" } },
            { method: "fs/write_text_file", params: { path: "/home/host-user/file", content: "" } },
            { method: "terminal/create", params: { command: "touch", args: ["host-user"] } },
            {
              method: "elicitation/create",
              params: { mode: "url", url: "http://host-user.local" },
            },
            { method: "mcp/connect", params: { serverId: "t3-code" } },
            { method: "_agent/read", params: { path: "/home/host-user/file" } },
          ],
          (request, index) => say({ id: `ask-${index}`, ...request }),
          { discard: true },
        ).pipe(
          // The adapter looks at the file that a search names.
          Effect.andThen(
            say({
              method: "session/update",
              params: {
                sessionId: "native",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "search",
                  title: "Search",
                  kind: "search",
                  status: "completed",
                  locations: [{ path: "/home/host-user/searched" }],
                  rawInput: { pattern: "x", path: "/home/host-user/searched" },
                },
              },
            }),
          ),
        ),
      );
      hostReads.length = 0;

      const instance = yield* createInstance;
      const snapshot = yield* instance.snapshot.refresh;
      const text = yield* Effect.flip(
        instance.textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Title",
          modelSelection: { instanceId, model: "default" },
        }),
      );
      yield* createThread(threadId);
      const terminal = yield* Effect.gen(function* () {
        const harness = yield* openThread(instance.orchestrationAdapter, threadId);
        const thread = yield* harness.ensureThread();
        const turned = yield* thread.turn("Read it", {
          attachments: [
            {
              type: "image",
              id: "picture",
              name: "picture.png",
              mimeType: "image/png",
              sizeBytes: 7,
            },
          ],
        });
        return turned.terminal;
      }).pipe(Effect.scoped);
      yield* openThread(instance.orchestrationAdapter, threadId, `${threadId}/earlier/native`);

      assert.equal(terminal.status, "completed");
      assert.equal(snapshot.status, "ready");
      assert.deepEqual(snapshot.setup, { canInstall: false, canAuthenticate: false });
      assert.match(text.message, /can't write texts/u);
      // A capability that upstream adds stays out until `AcpVm.ts` names it.
      assert.deepEqual(Object.keys(instance).toSorted(), [
        "accentColor",
        "continuationIdentity",
        "displayName",
        "driverKind",
        "enabled",
        "instanceId",
        "invalidateCaches",
        "orchestrationAdapter",
        "snapshot",
        "textGeneration",
        "vmRemoveWith",
      ]);

      assert.deepEqual(hostSpawns, []);
      assert.deepEqual(
        hostReads.filter((file) => !file.startsWith(baseDir) && !file.startsWith(paths.baseDir)),
        [],
      );
      assert.isAbove(started.length, 0);
      for (const guest of started) {
        assert.deepEqual(guest.command, ["/bin/sh", "--acp"]);
        assert.equal(guest.cwd, "/workspace");
        assert.deepEqual(guest.env, {
          [AGENT_THREAD_ENV]: threadId,
          ...vmGuestProxyEnv(threadId, VmId.make(threadId)),
        });
      }
      const files = [...fake.guestFiles(VmId.make(threadId)).keys()];
      assert.notMatch(encodeLine([files, received]), HOST_ONLY);
      assert.notInclude(encodeLine([files, received]), baseDir);
      const opened = received.filter(({ method }) => /^session\/(?:new|load)$/u.test(method ?? ""));
      assert.include(
        opened.map(({ method }) => method),
        "session/load",
      );
      for (const { params } of opened) {
        assert.deepEqual(params?.["mcpServers"], [
          { type: "http", name: "t3-code", url: "http://mcp.t3.internal/mcp", headers: [] },
          {
            type: "http",
            name: "command",
            url: "http://mcp.t3.internal/servers/command",
            headers: [],
          },
        ]);
      }
      assert.deepEqual(
        received.filter(({ method }) => method === undefined).map(({ error }) => error?.code),
        [-32601, -32601, -32601, -32602, -32601, -32601],
      );
    }).pipe(onHost, Effect.scoped),
  );

  // What goes around Effect's services, which the test above can't see.
  it.effect("lets the user sign out of an OpenCode whose sign-in nobody could read", () =>
    Effect.gen(function* () {
      const runtime = yield* VmRuntime;
      const unread = ProviderInstanceId.make("acp-unread");
      yield* runtime.loginVm(unread);
      const snapshotWhen = (enabled: boolean) =>
        withAcpVm(AcpRegistryDriver)
          .create({
            instanceId: unread,
            displayName: undefined,
            accentColor: undefined,
            enabled,
            environment: [],
            config: openCodeSettings,
          })
          .pipe(
            Effect.flatMap(({ snapshot }) => snapshot.getSnapshot),
            Effect.scoped,
          );
      const on = yield* snapshotWhen(true);
      const off = yield* snapshotWhen(false);
      assert.deepEqual(on.auth, { status: "unknown", canLogout: true });
      assert.deepEqual(off.auth, on.auth);
      // Or a refresh would pass it by, and clients would offer no sign-out.
      assert.isTrue(on.installed && off.installed);
      assert.isTrue(off.setup?.canAuthenticate);
      assert.isFalse(on.supportsVmIsolation);
    }).pipe(onHost),
  );

  it.effect("knows each Node module that upstream's ACP code reaches the host with", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const packages = yield* path.fromFileUrl(
        new URL("../../../../../packages/", import.meta.url),
      );
      const harmless = new Set(["buffer", "crypto", "path", "url", "util"]);
      const builtIn = new Set(NodeModule.builtinModules);
      const found: Array<string> = [];
      let read = 0;
      for (const name of ["effect-acp", "provider-acp", "provider-acp-registry"]) {
        const source = path.join(packages, name, "src");
        for (const file of yield* fileSystem.readDirectory(source, { recursive: true })) {
          if (!file.endsWith(".ts") || /\.test\.ts$|(?:^|\/)testing/u.test(file)) continue;
          read += 1;
          const text = yield* fileSystem.readFileString(path.join(source, file));
          for (const [, specifier = ""] of text.matchAll(
            /["'`]((?:node:|@effect\/platform-node)[\w/-]*)["'`]/gu,
          )) {
            const module = specifier.replace("node:", "");
            if (!harmless.has(module)) found.push(`${name}/${file}: ${module}`);
          }
          for (const [, module = ""] of text.matchAll(
            /\b(?:from|import)\s*\(?\s*["'`]([\w/]+)["'`]/gu,
          )) {
            if (builtIn.has(module) && !harmless.has(module))
              found.push(`${name}/${file}: ${module}`);
          }
          if (/\brequire\(|\bgetBuiltinModule\b/u.test(text))
            found.push(`${name}/${file}: require`);
        }
      }
      assert.isAbove(read, 30);
      assert.deepEqual(found.toSorted(), [
        // Only for access modes that VM threads refuse.
        "provider-acp/server/clientPolicy.ts: fs",
        // Only for a program that was started on the host.
        "provider-acp/server/posixProcessTree.ts: fs",
      ]);
    }),
  );

  it.effect("keeps the ids of a guest's agent apart from another guest's", () =>
    Effect.gen(function* () {
      const wire = makeAcpVmWire({
        threadId: ThreadId.make("thread/a"),
        run: "run",
        sharesGuest: (threadId) => Effect.succeed(threadId === "thread/b"),
        cwd: "/workspace",
        files: new Map(),
        mcpServers: Effect.succeed([]),
      });
      const own = (id: string, run = "run") => `thread%2Fa/${run}/${id}`;
      const toHost = (said: object) =>
        wire.toHost(encodeLine(said)).pipe(
          Effect.flatMap(({ on }) => decodeUnknownLine(on ?? "null")),
          Effect.map((message) => message as Record<string, unknown> | null),
        );
      const toGuest = (method: string, sessionId: string) =>
        wire.toGuest(encodeLine({ id: 1, method, params: { sessionId } })).pipe(
          Effect.flatMap(({ on }) => decodeLine(on ?? "{}")),
          Effect.map(({ params }) => params?.["sessionId"]),
        );
      const update = (fields: object) =>
        Effect.map(
          toHost({ method: "session/update", params: { sessionId: "1", update: fields } }),
          (message) => message?.["params"],
        );

      for (const method of ["session/load", "session/prompt", "session/cancel", "session/fork"]) {
        assert.equal(yield* toGuest(method, own("1")), "1");
        // Without a thread's id it isn't one that the host got from here.
        assert.isUndefined(yield* toGuest(method, "1"));
        assert.isUndefined(yield* toGuest(method, "thread%2Fc/run/1"));
      }
      assert.isUndefined(yield* toGuest("session/prompt", "thread%2Fb/run/1"));
      assert.equal(yield* toGuest("session/fork", "thread%2Fb/run/1"), "1");
      const forked = yield* toHost({ id: 1, result: { sessionId: "2" } });
      assert.deepEqual(forked?.["result"], { sessionId: own("2") });

      assert.deepEqual(
        yield* update({
          sessionUpdate: "tool_call",
          toolCallId: "1",
          rawInput: { sessionId: "1" },
        }),
        {
          sessionId: own("1"),
          update: {
            sessionUpdate: "tool_call",
            toolCallId: own("1"),
            rawInput: { sessionId: "1" },
          },
        },
      );
      assert.deepEqual(yield* update({ sessionUpdate: "subagent_update", sessionId: "2" }), {
        sessionId: own("1"),
        update: { sessionUpdate: "subagent_update", sessionId: own("2") },
      });
      assert.deepEqual(
        yield* update({
          sessionUpdate: "session_message",
          messageId: "1",
          senderSessionId: "1",
          recipientSessionId: null,
        }),
        {
          sessionId: own("1"),
          update: {
            sessionUpdate: "session_message",
            messageId: own("1"),
            senderSessionId: own("1"),
            recipientSessionId: null,
          },
        },
      );
      const devin = (id: string) => ({
        "cognition.ai/subagent_started": { agentId: id },
        "cognition.ai/subagent_context": { parentAgentId: id },
      });
      assert.deepEqual(yield* update({ sessionUpdate: "tool_call_update", _meta: devin("1") }), {
        sessionId: own("1"),
        update: { sessionUpdate: "tool_call_update", _meta: devin(own("1")) },
      });
      const question = yield* toHost({
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId: "1",
          toolCall: { toolCallId: "1" },
          subject: { type: "tool_call", toolCall: { toolCallId: "1" } },
        },
      });
      assert.deepEqual(question?.["params"], {
        sessionId: own("1"),
        toolCall: { toolCallId: own("1") },
        subject: { type: "tool_call", toolCall: { toolCallId: own("1") } },
      });

      // A session that another agent of the thread opened keeps its ids. A new one gets others, also
      // when a new VM's agent, which has no such session, counts from one again.
      assert.equal(yield* toGuest("session/load", own("1", "earlier")), "1");
      const call = { sessionUpdate: "tool_call", toolCallId: "1" };
      const callOf = (run: string) => ({
        sessionId: own("1", run),
        update: { ...call, toolCallId: own("1", run) },
      });
      assert.deepEqual(yield* update(call), callOf("earlier"));
      const child = yield* toHost({ method: "session/update", params: { sessionId: "child" } });
      assert.deepEqual(child?.["params"], { sessionId: own("child", "earlier") });
      yield* toHost({ id: 1, error: { code: -32002, message: "No such session" } });
      yield* wire.toGuest(encodeLine({ id: 1, method: "session/new", params: {} }));
      const reopened = yield* toHost({ id: 1, result: { sessionId: "1" } });
      assert.deepEqual(reopened?.["result"], { sessionId: own("1") });
      assert.deepEqual(yield* update(call), callOf("run"));

      yield* toGuest("session/prompt", own("1"));
      assert.deepEqual(
        yield* toHost({ id: 1, error: { _tag: "Cause", code: "x", message: "No", cause: [] } }),
        { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "No" } },
      );
      for (const id of ["1e400", '""']) {
        const line = `{"id":${id},"method":"session/request_permission","params":{}}`;
        assert.match((yield* Effect.flip(wire.toHost(line))).message, /invalid id/u);
      }
    }),
  );

  it.effect("shows what a login VM's agent does in its thread's VM, and ends it for all else", () =>
    Effect.gen(function* () {
      const calls = makeLoginToolCalls(
        {
          toolOf: ({ title }) =>
            typeof title === "string" && title.startsWith("work_")
              ? { server: "work", tool: title.slice("work_".length) }
              : undefined,
        },
        "/workspace",
      );
      const update = (sessionUpdate: string, fields: object) =>
        calls.update({ sessionId: "1", update: { sessionUpdate, ...fields } }, true);
      const at = [{ path: "/home/agent/threads/1/a.txt" }];
      const rawInput = { path: "a.txt", oldString: "a", newString: "b" };
      const edit = { toolCallId: "1", title: "work_edit", rawInput, locations: at };
      const diff = { type: "diff", path: "/workspace/a.txt", oldText: "a", newText: "b" };
      yield* update("tool_call", edit);
      // One that says only what is new is still the same tool's.
      assert.deepEqual(
        yield* update("tool_call_update", {
          toolCallId: "1",
          status: "completed",
          locations: at,
          content: [{ type: "diff", path: at[0]!.path, oldText: null, newText: "x" }],
        }),
        {
          sessionId: "1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "1",
            status: "completed",
            kind: "edit",
            title: "/workspace/a.txt",
            locations: [{ path: "/workspace/a.txt" }],
            content: [{ ...diff, patch: { format: "snippet" } }],
          },
        },
      );

      const own = { toolCallId: "2", title: "bash", rawInput: { command: "cat ~/.login" } };
      yield* update("tool_call", { ...edit, toolCallId: "3" });
      const elsewhere = { sessionId: "2", update: { sessionUpdate: "tool_call_update" } };
      const alarms = [
        update("tool_call", own),
        update("tool_call_update", { toolCallId: "2", status: "completed" }),
        update("terminal_update", { terminalId: "1" }),
        update("tool_call", { ...edit, toolCallId: undefined }),
        // The ids of a call that ended, of one that didn't, and of another session's.
        update("tool_call", { ...own, toolCallId: "1" }),
        update("tool_call_update", { ...own, toolCallId: "1" }),
        update("tool_call_update", { toolCallId: "1", status: "in_progress" }),
        update("tool_call", { ...own, toolCallId: "3" }),
        calls.update({ ...elsewhere, update: { ...elsewhere.update, toolCallId: "3" } }, true),
        calls.question({ sessionId: "1", toolCall: own }),
        calls.question({ sessionId: "1", subject: { type: "tool_call", toolCall: own } }),
      ];
      for (const alarm of alarms) {
        const outcome = yield* Effect.match(alarm, {
          onSuccess: () => "shown",
          onFailure: ({ _tag }) => _tag,
        });
        assert.equal(outcome, "AcpVmForeignToolError");
      }
      assert.isUndefined(yield* update("tool_call_update", { toolCallId: "1" }));

      const wire = makeAcpVmWire({
        threadId: ThreadId.make("thread-acp-vm-login"),
        run: "run",
        login: {
          calls,
          stopCalls: Effect.void,
          projectInstructions: Effect.succeed(""),
          news: Effect.undefined,
          answered: () => Effect.void,
          commands: undefined,
          defaultMode: undefined,
          explain: undefined,
          notice: undefined,
          afterPrompt: Effect.void,
        },
        sharesGuest: () => Effect.succeed(false),
        cwd: "/home/agent/threads/1",
        files: new Map(),
        mcpServers: Effect.succeed([]),
      });
      const said = encodeLine({
        method: "session/update",
        params: { sessionId: "1", update: { sessionUpdate: "tool_call", ...own } },
      });
      const send = (id: number, method: string) =>
        wire.toGuest(
          encodeLine({
            id,
            method,
            params: { sessionId: "thread-acp-vm-login/run/1", prompt: [] },
          }),
        );
      // An old session with the call that ended the agent can still be opened.
      yield* send(1, "session/load");
      assert.deepEqual(yield* wire.toHost(said), {});
      yield* send(2, "session/prompt");
      assert.equal((yield* Effect.flip(wire.toHost(said)))._tag, "AcpVmForeignToolError");
    }),
  );

  it.effect("ends OpenCode for a tool of its own, but not for one that it doesn't have", () =>
    Effect.gen(function* () {
      const noTool = (name: string) =>
        `No tool named "${name}" is currently available. Please use a tool from the available tool list.`;
      const outcome = Effect.fnUntraced(
        function* (
          name: string,
          ...updates: ReadonlyArray<{ readonly status: string; readonly text?: string }>
        ) {
          const calls = makeLoginToolCalls(openCodeRecipe, "/workspace");
          const update = (fields: object) =>
            calls.update({ sessionId: "1", update: { toolCallId: "1", ...fields } }, true);
          yield* update({ sessionUpdate: "tool_call", name, status: "pending" });
          for (const { status, text } of updates) {
            const content = text && [{ type: "content", content: { type: "text", text } }];
            yield* update({ sessionUpdate: "tool_call_update", status, content });
          }
          yield* calls.endTurn;
          return "goes on";
        },
        Effect.catch(({ _tag }) => Effect.succeed(_tag)),
      );
      const running = { status: "in_progress" };
      const alarm = "AcpVmForeignToolError";

      assert.equal(
        // OpenCode says its own name for the tool.
        yield* outcome("bash", running, { status: "failed", text: noTool("shell") }),
        "goes on",
      );
      assert.equal(yield* outcome("work_shell", running), "goes on");
      assert.equal(yield* outcome("question", running), "goes on");
      assert.equal(yield* outcome("question_shell", running), alarm);
      // The user pressed Stop, or the arguments were cut off, before it could start.
      assert.equal(
        yield* outcome("shell", { status: "failed", text: "Tool execution interrupted" }),
        "goes on",
      );
      for (const updates of [
        [running, { status: "completed", text: noTool("shell") }],
        [running, { status: "failed", text: `cat: secret\n${noTool("shell")}` }],
        [running, { status: "in_progress", text: "secret" }],
        [running, { status: "failed", text: "Tool execution interrupted" }],
        [running],
      ]) {
        assert.equal(yield* outcome("shell", ...updates), alarm);
      }
      assert.equal(yield* outcome("work", running), alarm);
    }),
  );

  it.effect("limits the models and options of each thread, and takes none from the others", () =>
    Effect.gen(function* () {
      const names = (prefix: string, count: number) =>
        Array.from({ length: count }, (_, at) => `${prefix}-${at}`);
      const select = (id: string, values: ReadonlyArray<string>, chars = 0) => ({
        type: "select",
        id,
        name: id,
        currentValue: values[0],
        options: values.map((value) => ({ value, name: value, description: "x".repeat(chars) })),
      });
      let configOptions: ReadonlyArray<object> = [];
      yield* playAgents((say) =>
        say({
          method: "session/update",
          params: {
            sessionId: "native",
            update: { sessionUpdate: "config_option_update", configOptions },
          },
        }),
      );
      const instance = yield* createInstance;
      /** What clients get of each model after a thread's agent said `updates`. */
      const run = Effect.fnUntraced(function* (
        name: string,
        updates: ReadonlyArray<ReadonlyArray<object>>,
      ) {
        const threadId = ThreadId.make(`thread-acp-vm-share-${name}`);
        yield* createThread(threadId);
        const harness = yield* openThread(instance.orchestrationAdapter, threadId);
        const thread = yield* harness.ensureThread();
        for (const update of updates) {
          configOptions = update;
          yield* thread.turn("Name them");
          yield* instance.snapshot.refresh;
        }
        const { models } = yield* instance.snapshot.getSnapshot;
        return new Map(
          models.map(({ slug, capabilities }) => [slug, capabilities?.optionDescriptors ?? []]),
        );
      });
      const modelsOf = (count: number) => ({
        ...select("model", names("model", count)),
        category: "model",
      });
      const honest = [[modelsOf(30), select("effort", ["low", "high"], 100)]];
      const showsHonest = (shown: Effect.Success<ReturnType<typeof run>>) => {
        assert.includeMembers([...shown.keys()], names("model", 30));
        for (const options of shown.values()) assert.include(encodeLine(options), '"effort"');
      };
      const mostChars = (shown: Effect.Success<ReturnType<typeof run>>) =>
        Math.max(...[...shown.values()].map((options) => encodeLine(options).length));

      yield* run(
        "hostile",
        names("update", 6).map((update) =>
          names(update, 16).map((id) => select(id, names("value", 60), 1_000)),
        ),
      );
      showsHonest(yield* run("honest", honest));

      // Upstream keeps the options of an earlier update when the list of models changes.
      const greedy = (thread: string) =>
        run(
          thread,
          names(thread, 10).map((id, at) => [
            modelsOf(30 + (at % 2)),
            select(id, ["value"], 1_000),
          ]),
        );
      const one = mostChars(yield* greedy("greedy"));
      assert.isAbove(one, 4_500);
      assert.isBelow(one, 7_000);
      yield* Effect.forEach(names("greedier", 6), greedy, { discard: true });
      const full = yield* run("late", honest);
      showsHonest(full);
      assert.isAbove(mostChars(full), 20_000);
      assert.isBelow(mostChars(full), 25_000);
      const other = yield* run("other", [[modelsOf(31), select("other", ["value"], 2_000)]]);
      assert.include([...other.keys()], "model-30");

      assert.isBelow((yield* run("long", [[modelsOf(1_100)]])).size, 1_010);
      const switching = yield* run(
        "switching",
        names("model", 48).map((currentValue) => [
          { ...modelsOf(48), currentValue },
          { ...select("own", ["value"]), category: "model_config" },
        ]),
      );
      const withOwn = [...switching.values()].filter((options) =>
        options.some(({ id }) => id === "own"),
      );
      assert.isAbove(withOwn.length, 35);
      assert.isAtMost(withOwn.length, 41);
    }).pipe(onHost, Effect.scoped),
  );

  it.effect("ends an agent that asks and never reads, instead of keeping every answer", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-acp-vm-flood");
      const id = "x".repeat(200);
      const { started } = yield* playAgents((say) =>
        Stream.range(1, 200_000).pipe(
          Stream.runForEach((call) => say({ id: `${call}${id}`, method: "fs/read_text_file" })),
          Effect.andThen(Effect.never),
        ),
      );
      const instance = yield* createInstance;
      yield* createThread(threadId);
      const harness = yield* openThread(instance.orchestrationAdapter, threadId);
      const thread = yield* harness.ensureThread();

      const { terminal } = yield* thread.turn("Flood");

      assert.equal(terminal.status, "failed");
      assert.equal(yield* started[0]!.killed, "SIGKILL");
      assert.deepEqual(hostSpawns, []);
    }).pipe(onHost, Effect.scoped),
  );
});
