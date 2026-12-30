import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { VmId } from "@t3tools/contracts/vm";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { VM_GUEST_PROXY_ENV } from "@t3tools/vm-firecracker/runtime";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderProcesses from "../../process/providerProcesses.ts";
import * as VmThreadWorkspace from "../../vm/VmThreadWorkspace.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
  CLAUDE_T3_MCP_TOOL_WILDCARD,
  ClaudeAgentSdkQueryRunner,
  claudeMcpQueryOverrides,
  layerQueryRunner,
  makeClaudeQueryOptions,
} from "./ClaudeAdapter.ts";
import { CLAUDE_VM_BINARY, claudeVmMcpOverrides, syncClaudeVmMirror } from "./ClaudeVm.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;

// An instance as a host configures it: every value here names the host.
const HOST_SETTINGS = {
  ...Schema.decodeSync(ClaudeSettings)({ autoCompactWindow: "300000" }),
  binaryPath: "/home/host-user/.local/bin/claude",
  launchArgs:
    '--add-dir /home/host-user/shared --plugin-dir /home/host-user/plugin --settings /home/host-user/settings.json --append-system-prompt "host prompt" --chrome',
};

const hostMcpSession = (
  threadId: ThreadId,
  authorizationHeader: string,
): McpProviderSession.McpProviderSessionConfig =>
  ({
    environmentId: EnvironmentId.make(`environment-${threadId}`),
    threadId,
    providerSessionId: `mcp-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader,
    browserToolsAvailable: true,
    tools: {
      servers: [
        {
          name: "host-db",
          transport: {
            type: "stdio",
            command: "/home/host-user/db-mcp",
            args: [],
            env: [{ name: "DB_TOKEN", value: "db-secret", sensitive: true }],
          },
        },
        {
          name: "host-api",
          transport: { type: "http", url: "https://mcp.example.com/host-api", headers: [] },
        },
      ],
      disabledSkills: [],
      fingerprint: "user-servers",
    },
  }) as McpProviderSession.McpProviderSessionConfig;

describe("Claude query options in a VM", () => {
  // Instance launch arguments name host paths and settings, so none of them reach a VM's CLI.
  it("gives a VM thread guest paths and none of the instance's launch arguments", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: MODEL_SELECTION,
      nativeThreadId: "native-vm",
      resume: false,
      cwd: "/workspace",
      vm: true,
      attachmentsDir: "/home/host-user/.t3/userdata/attachments",
      appendSystemPromptFileText: "host prompt file",
      toolSearchOverride: "true",
      sdkSettings: { skillOverrides: { review: "off" } },
      settings: HOST_SETTINGS,
    });
    assert.equal(options.cwd, "/workspace");
    assert.deepEqual(options.additionalDirectories, ["/workspace", "/home/agent/.t3/attachments"]);
    assert.equal(options.pathToClaudeCodeExecutable, CLAUDE_VM_BINARY);
    assert.isUndefined(options.plugins);
    assert.deepEqual(options.extraArgs, { "thinking-display": "summarized" });
    assert.notInclude(JSON.stringify(options), "host");
    // The host's settings files decide tool search; the guest CLI reads only its own.
    assert.isUndefined(
      typeof options.settings === "object" ? options.settings.env?.ENABLE_TOOL_SEARCH : undefined,
    );
    // WebFetch's preflight goes straight to api.anthropic.com, which the VM cannot reach.
    assert.deepInclude(options.settings, {
      skillOverrides: { review: "off" },
      skipWebFetchPreflight: true,
    });
  });

  it("runs the guest's own CLI when no instance settings are given", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: MODEL_SELECTION,
      nativeThreadId: "native-vm",
      resume: false,
      cwd: "/workspace",
      vm: true,
    });
    assert.equal(options.pathToClaudeCodeExecutable, CLAUDE_VM_BINARY);
  });

  // The session keeps only the stdio servers opted into VM threads; they run on the host.
  it("gives a VM thread T3's server and its stdio servers as proxy routes, with no token or command", () => {
    const threadId = ThreadId.make("thread-claude-mcp-vm");
    const vmOverrides = (authorizationHeader: string) =>
      claudeVmMcpOverrides(
        claudeMcpQueryOverrides({
          mcpSession: hostMcpSession(threadId, authorizationHeader),
          readOnlySandbox: false,
          allowedTools: ["Read"],
        }),
        { name: "t3-code", timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS },
      );
    const overrides = vmOverrides("Bearer secret-claude-token");
    assert.deepEqual(overrides, {
      allowedTools: ["Read", CLAUDE_T3_MCP_TOOL_WILDCARD],
      mcpServers: {
        "host-db": { type: "http", url: "http://mcp.t3.internal/servers/host-db" },
        "t3-code": {
          type: "http",
          url: "http://mcp.t3.internal/mcp",
          timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
        },
      },
    });
    // The proxy reads the current token, so a rotation leaves the live query as it is.
    assert.deepEqual(vmOverrides("Bearer rotated-claude-token"), overrides);
  });

  // The options are rebuilt for the guest, so a host thread's MCP config never crosses intact.
  it("keeps the MCP token and every host path out of a VM thread's options", () => {
    const hostOverrides = claudeMcpQueryOverrides({
      mcpSession: hostMcpSession(ThreadId.make("thread-claude-vm-options"), "Bearer t3-secret"),
      readOnlySandbox: false,
    });
    // As in a session, which rewrites the servers before the options are built.
    const { mcpServers } = claudeVmMcpOverrides(hostOverrides, {
      name: "t3-code",
      timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
    });
    const options = makeClaudeQueryOptions({
      modelSelection: MODEL_SELECTION,
      nativeThreadId: "native-vm",
      resume: false,
      cwd: "/workspace",
      vm: true,
      attachmentsDir: "/home/host-user/.t3/userdata/attachments",
      appendSystemPromptFileText: "host prompt file",
      settings: HOST_SETTINGS,
      ...(mcpServers === undefined ? {} : { mcpServers }),
    });
    assert.deepEqual(options.mcpServers, {
      "host-db": { type: "http", url: "http://mcp.t3.internal/servers/host-db" },
      "t3-code": {
        type: "http",
        url: "http://mcp.t3.internal/mcp",
        timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
      },
    });
    const serialized = JSON.stringify(options);
    for (const hostValue of [
      "t3-secret",
      "Bearer",
      "127.0.0.1",
      "db-secret",
      "DB_TOKEN",
      "host-api",
      "/home/host-user",
    ]) {
      assert.notInclude(serialized, hostValue);
    }
  });
});

const runnerLayer = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
);

describe("Claude in a thread's VM", () => {
  const threadId = ThreadId.make("thread-vm");
  const vmId = VmId.make(threadId);
  const nativeSessionId = "22222222-2222-4222-8222-222222222222";
  const guestTranscript = `/home/agent/.claude/projects/-workspace/${nativeSessionId}.jsonl`;
  // What the adapter's merged instance environment holds on a real host.
  const hostEnvironment = {
    PATH: "/host/bin",
    HOME: "/home/host-user",
    CLAUDE_CONFIG_DIR: "/home/host-user/.claude-work",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-host-secret",
    ANTHROPIC_API_KEY: "sk-ant-api-host-secret",
    TUDUDI_API_TOKEN: "host-canary",
    NODE_EXTRA_CA_CERTS: "/home/host-user/ca.pem",
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
  };
  const vmTranscriptLine = (uuid: string, parentUuid: string | null, message: unknown) =>
    JSON.stringify({
      ...sessionEntry(uuid, parentUuid, message),
      sessionId: nativeSessionId,
      cwd: "/workspace",
    });

  const hostMachinery = { wrapped: 0, registered: 0, listings: 0 };
  const vmRunner = layerQueryRunner.pipe(
    Layer.provide(PortScanner.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
    Layer.provide(
      Layer.succeed(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ command, args }) =>
          Effect.sync(() => {
            hostMachinery.wrapped += 1;
            return { command, args, unit: "t3code-claude-vm-test.scope" };
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(ProviderProcesses.ProviderProcesses, {
        hasOtherLiveOwner: false,
        register: () => {
          hostMachinery.registered += 1;
          return () => {};
        },
      }),
    ),
    Layer.provide(
      Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.command === "ps") {
              hostMachinery.listings += 1;
            }
            return spawner.spawn(command);
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer)),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const vmLayer = vmRunner.pipe(
    Layer.provideMerge(VmThreadWorkspace.layer),
    Layer.provideMerge(VmRuntimeFake.layer()),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-runner-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  // Where the workspace service copies transcripts back from.
  const vmMirrorDir = Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join((yield* ServerConfig.ServerConfig).baseDir, "vm", "mirrors", threadId);
  });

  const openInVm = (input: {
    readonly mirrorDir: string;
    readonly resume?: true;
    readonly identity: { readonly sessionId: string } | { readonly resume: string };
  }) =>
    Effect.gen(function* () {
      const runner = yield* ClaudeAgentSdkQueryRunner;
      return yield* runner.open({
        threadId,
        providerSessionId: ProviderSessionId.make("session-vm"),
        ...(input.resume ? { resume: true } : {}),
        vm: {
          execution: {
            threadId,
            vmId,
            folder: "/workspace",
            mirrorDir: input.mirrorDir,
            guestAuth: "oauth",
          },
          branch: "t3/vm-thread",
        },
        options: {
          ...input.identity,
          model: "claude-haiku-4-5",
          tools: [],
          permissionMode: "default",
          pathToClaudeCodeExecutable: CLAUDE_VM_BINARY,
          cwd: "/workspace",
          env: hostEnvironment,
        },
      });
    });

  it.effect(
    "runs the CLI in the VM with only the guest environment and mirrors its transcripts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mirrorDir = yield* vmMirrorDir;
        const fake = yield* FakeVmRuntime;
        Object.assign(hostMachinery, { wrapped: 0, registered: 0, listings: 0 });
        const session = yield* openInVm({ mirrorDir, identity: { sessionId: nativeSessionId } });
        const result = yield* Deferred.make<void>();
        yield* session.messages.pipe(
          Stream.runForEach((message) =>
            message.type === "result" ? Deferred.succeed(result, undefined) : Effect.void,
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
        yield* session.offer({
          type: "user",
          message: { role: "user", content: "Edit the file." },
          parent_tool_use_id: null,
          session_id: nativeSessionId,
        });
        const guest = yield* Queue.take(fake.spawned);
        yield* guest.stdin.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.includes('"type":"user"')),
          Stream.runHead,
        );
        fake.guestFiles(vmId).set(guestTranscript, new TextEncoder().encode("{}\n"));
        yield* guest.writeStdout(
          `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: nativeSessionId })}\n`,
        );
        yield* Deferred.await(result);

        // The guest shell adds the user's plugins from its own drive, then runs the CLI.
        assert.deepEqual(guest.command.slice(0, 2), ["/bin/sh", "-c"]);
        assert.deepEqual(guest.command.slice(3, 5), ["claude", CLAUDE_VM_BINARY]);
        assert.equal(guest.cwd, "/workspace");
        const { CLAUDE_AGENT_SDK_VERSION: _sdkVersion, ...guestEnv } = guest.env ?? {};
        assert.deepEqual(guestEnv, {
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
          CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
          T3CODE_THREAD_ID: threadId,
          // The host reads the thread's task list from the mirror under this id.
          CLAUDE_CODE_TASK_LIST_ID: threadId,
          ANTHROPIC_BASE_URL: "http://api.t3.internal",
          CLAUDE_CODE_OAUTH_TOKEN: "t3-vm-placeholder",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          ...VM_GUEST_PROXY_ENV,
        });
        const guestVisible = JSON.stringify([guest.command, guest.env]);
        for (const hostValue of ["host-secret", "host-canary", "/home/host-user", "/host/bin"]) {
          assert.notInclude(guestVisible, hostValue);
        }
        assert.deepEqual(hostMachinery, { wrapped: 0, registered: 0, listings: 0 });

        // It outlives the VM's hibernations: idle lets the VM sleep, and wake holds it again.
        assert.isTrue(yield* session.vm!.wake);
        yield* session.vm!.idle;
        const calls = yield* fake.calls;
        assert.isTrue(calls.some((call) => call.type === "spawn" && call.persistent === true));
        assert.isTrue(calls.some((call) => call.type === "idle"));
        const provision = calls.find((call) => call.type === "exec");
        assert.include(provision?.type === "exec" ? provision.command : [], "t3/vm-thread");
        assert.deepEqual(
          calls.flatMap((call) => (call.type === "pull" ? [call.guestPath] : [])),
          ["/home/agent/.claude/projects", "/home/agent/.claude/tasks"],
        );
        assert.equal(
          yield* fileSystem.readFileString(
            path.join(mirrorDir, "projects", "-workspace", `${nativeSessionId}.jsonl`),
          ),
          "{}\n",
        );
        yield* guest.exit(0);
        yield* session.close;
      }).pipe(Effect.provide(vmLayer)),
  );

  // Spawn filters too; this keeps host values out of everything the SDK holds for the guest's CLI.
  it.effect("hands the SDK only the guest environment", () =>
    Effect.gen(function* () {
      const mirrorDir = yield* vmMirrorDir;
      const fake = yield* FakeVmRuntime;
      const session = yield* openInVm({ mirrorDir, identity: { sessionId: nativeSessionId } });
      yield* session.messages.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      const guest = yield* Queue.take(fake.spawned);
      const sdkEnvironment = JSON.stringify(
        vi.mocked(ClaudeSdk.query).mock.lastCall?.[0].options?.env,
      );
      assert.include(sdkEnvironment, "t3-vm-placeholder");
      for (const hostValue of ["host-secret", "host-canary", "/home/host-user", "/host/bin"]) {
        assert.notInclude(sdkEnvironment, hostValue);
      }
      yield* guest.exit(0);
      yield* session.close;
    }).pipe(Effect.provide(vmLayer)),
  );

  it.effect("reads a recovered turn's history from the guest, not a stale mirror", () =>
    Effect.gen(function* () {
      const mirrorDir = yield* vmMirrorDir;
      const fake = yield* FakeVmRuntime;
      // The turn ended on a failed request after the last pull: Claude must not re-run it.
      fake.guestFiles(vmId).set(
        guestTranscript,
        new TextEncoder().encode(
          [
            vmTranscriptLine("cccccccc-0000-4000-8000-000000000001", null, {
              role: "user",
              content: "hello",
            }),
            vmTranscriptLine(
              "cccccccc-0000-4000-8000-000000000002",
              "cccccccc-0000-4000-8000-000000000001",
              { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "x" }] },
            ),
          ].join("\n"),
        ),
      );
      const session = yield* openInVm({
        mirrorDir,
        resume: true,
        identity: { resume: nativeSessionId },
      });
      yield* session.messages.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      const guest = yield* Queue.take(fake.spawned);
      assert.isUndefined(guest.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN);
      const calls = (yield* fake.calls).map((call) => call.type);
      assert.isBelow(calls.indexOf("pull"), calls.indexOf("spawn"));
      yield* guest.exit(0);
      yield* session.close;
    }).pipe(Effect.provide(vmLayer)),
  );

  it.effect("copies the mirror into a recreated VM so the CLI can resume", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mirrorDir = yield* vmMirrorDir;
      yield* fileSystem.makeDirectory(path.join(mirrorDir, "projects", "-workspace"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(mirrorDir, "projects", "-workspace", `${nativeSessionId}.jsonl`),
        "{}\n",
      );
      const fake = yield* FakeVmRuntime;
      const session = yield* openInVm({ mirrorDir, identity: { resume: nativeSessionId } });
      yield* session.messages.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      const guest = yield* Queue.take(fake.spawned);
      assert.isTrue(fake.guestFiles(vmId).has(guestTranscript));
      assert.include(guest.command, `--resume=${nativeSessionId}`);
      yield* guest.exit(0);
      yield* session.close;
    }).pipe(Effect.provide(vmLayer)),
  );

  // Interrupts must reach the guest: a CLI that ignores its closed stdin is still ended.
  it.effect("ends the guest CLI when the session closes", () =>
    Effect.gen(function* () {
      const mirrorDir = yield* vmMirrorDir;
      const fake = yield* FakeVmRuntime;
      const session = yield* openInVm({ mirrorDir, identity: { sessionId: nativeSessionId } });
      yield* session.messages.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      const guest = yield* Queue.take(fake.spawned);
      yield* session.close;
      assert.oneOf(yield* guest.killed, ["SIGTERM", "SIGKILL"]);
    }).pipe(Effect.provide(vmLayer)),
  );

  it.effect("never replaces a host directory outside the thread's mirror", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mirrorDir = yield* vmMirrorDir;
      const outside = path.join(path.dirname(mirrorDir), "outside");
      yield* fileSystem.makeDirectory(outside, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outside, "keep"), "host");
      const fake = yield* FakeVmRuntime;
      fake.guestFiles(vmId).set("/home/agent/outside/forged", new TextEncoder().encode("x"));

      yield* syncClaudeVmMirror(
        { threadId, vmId, folder: "/workspace", mirrorDir, guestAuth: "oauth" },
        "../outside",
      );

      assert.deepEqual(yield* fileSystem.readDirectory(outside), ["keep"]);
    }).pipe(Effect.provide(vmLayer)),
  );
});

it.effect("reads a VM thread's subagent transcript from its mirror", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mirrorDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-mirror-" });
      const project = path.join(mirrorDir, "projects", "-workspace");
      const subagents = path.join(project, SESSION_ID, "subagents");
      yield* fileSystem.makeDirectory(subagents, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(project, `${SESSION_ID}.jsonl`),
        JSON.stringify({
          ...sessionEntry("dddddddd-0000-4000-8000-000000000000", null, {
            role: "user",
            content: "hello",
          }),
          cwd: "/workspace",
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(subagents, "agent-a1b2c3.jsonl"),
        [
          {
            ...sessionEntry("dddddddd-0000-4000-8000-000000000001", null, {
              role: "user",
              content: "look around",
            }),
            cwd: "/workspace",
            isSidechain: true,
            agentId: "a1b2c3",
          },
          {
            ...sessionEntry(
              "dddddddd-0000-4000-8000-000000000002",
              "dddddddd-0000-4000-8000-000000000001",
              {
                role: "assistant",
                model: "claude-haiku-4-5",
                content: [{ type: "text", text: "ok" }],
              },
            ),
            cwd: "/workspace",
            isSidechain: true,
            agentId: "a1b2c3",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const model = yield* runner.subagentModel({
        sessionId: SESSION_ID,
        agentId: "a1b2c3",
        dir: "/workspace",
        environment: { CLAUDE_CONFIG_DIR: mirrorDir },
        threadId: ThreadId.make("thread-vm-subagent"),
        providerSessionId: ProviderSessionId.make("session-vm-subagent"),
      });
      assert.equal(model, "claude-haiku-4-5");
    }).pipe(Effect.provide(runnerLayer)),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
