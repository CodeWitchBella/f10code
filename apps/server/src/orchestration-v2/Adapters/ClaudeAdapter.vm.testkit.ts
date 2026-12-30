import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { VmId } from "@t3tools/contracts/vm";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { extractedTextPath } from "../../attachmentPaths.ts";
import { attachmentRelativePath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { SandboxMode } from "../../sandboxMode.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { makeClaudeHarness, makeMcpSession, yieldTicks } from "./ClaudeAdapter.test.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const layerVmTest = Layer.mergeAll(
  VmRuntimeFake.layer().pipe(Layer.provide(NodeServices.layer)),
  AdapterHarness.testLayer(),
);

const makeVmHarness = Effect.fn("ClaudeAdapter.vm.makeHarness")(function* (
  options: Parameters<typeof makeClaudeHarness>[0] = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-vm-" });
  return yield* makeClaudeHarness({
    ...options,
    runtimePolicy: { ...options.runtimePolicy, isolation: "vm" },
    vm: { baseDir, guestAuth: Effect.succeed("oauth") },
  });
});

const fileAttachment = (id: string, name: string, mimeType: string, sizeBytes: number) =>
  ChatFileAttachment.make({
    type: "file",
    id: ChatAttachmentId.make(id),
    name,
    mimeType,
    sizeBytes,
  });

describe("ClaudeAdapter VM threads", () => {
  it.effect("opens a VM thread's turns in its VM with a mirror under the T3 home", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
      const adapter = yield* ClaudeAdapter.createClaudeAdapter(
        {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          displayName: undefined,
          accentColor: undefined,
          environment: [
            { name: "ANTHROPIC_API_KEY", value: "sk-ant-api-host-secret", sensitive: true },
          ],
          enabled: true,
          config: {
            ...DEFAULT_CLAUDE_SETTINGS,
            binaryPath: "/home/host-user/.local/bin/claude",
          },
        },
        { vmGuestAuth: Effect.succeed("apiKey") },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            fake.layer,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-claude-vm-" }),
            ProviderInstallationGate.layer,
          ),
        ),
      );
      const threadId = ThreadId.make("thread-claude-vm");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        isolation: "vm",
      });
      const modelSelection = {
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-sonnet-4-6",
      };
      const onBranch: typeof adapter = {
        ...adapter,
        openSession: (input) =>
          adapter.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              startTurn: (turn) =>
                session.startTurn({
                  ...turn,
                  appThread: { ...turn.appThread, branch: "t3/vm-thread" },
                }),
            })),
          ),
      };
      const harness = yield* AdapterHarness.open(onBranch, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-vm"),
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* harness.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* thread.startTurn("hello");

      const [opened] = fake.controller.openedInputs();
      assert.equal(opened?.vm?.branch, "t3/vm-thread");
      assert.equal(opened?.vm?.execution.guestAuth, "apiKey");
      assert.match(opened?.vm?.execution.mirrorDir ?? "", /\/vm\/mirrors\/thread-claude-vm$/u);
      assert.equal(opened?.options.cwd, "/workspace");
      assert.equal(opened?.options.pathToClaudeCodeExecutable, "/usr/local/bin/claude");
      assert.deepEqual(opened?.options.additionalDirectories, [
        "/workspace",
        "/home/agent/.t3/attachments",
      ]);
      assert.isUndefined(opened?.options.mcpServers);
      // Compaction forks and reopens the session on the host.
      assert.isUndefined(harness.session.prepareCompaction);
      assert.isUndefined(harness.session.applyPreparedCompaction);
      assert.isUndefined(harness.session.discardPreparedCompaction);
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  it.effect("sleeps a VM thread's process when idle, and replaces one its VM lost", () =>
    Effect.gen(function* () {
      let processAlive = true;
      let wakes = 0;
      let idles = 0;
      const h = yield* makeVmHarness({
        query: {
          vm: {
            wake: Effect.sync(() => {
              wakes += 1;
              return processAlive;
            }),
            idle: Effect.sync(() => {
              idles += 1;
            }),
            setMcpServers: () => Effect.void,
          },
        },
      });
      const turn = h.startTurn("hello").pipe(Effect.andThen(h.finishTurn()));

      yield* turn;
      yield* h.runtime.sleep!;
      assert.equal(idles, 1);

      yield* turn;
      assert.equal(wakes, 1);
      assert.equal(h.claude.processCount(), 1);

      processAlive = false;
      yield* turn;
      assert.equal(wakes, 2);
      assert.equal(h.claude.processCount(), 2);
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The host builds mirror paths from the session id, so a guest-chosen one must not name a path.
  it.effect("never adopts a session id from the guest that is not a Claude session id", () =>
    Effect.gen(function* () {
      const h = yield* makeVmHarness();
      yield* h.startTurn("hello");
      yield* h.claude.emitAndWait(F.init({ session_id: "../../../../outside-the-mirror" }));
      yield* h.finishTurn();
      assert.equal(
        h.lastProviderThread().nativeThreadRef?.nativeId,
        h.providerThread.nativeThreadRef?.nativeId,
      );
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  it.effect("drops the icon address a guest names for a tool", () =>
    Effect.gen(function* () {
      const h = yield* makeVmHarness();
      yield* h.startTurn("hello");
      yield* h.claude.emitAndWait(
        F.assistantToolUse(
          { id: "call", name: "mcp__weather__get_weather", input: {} },
          { toolUseMeta: [{ id: "call", icon_url: "http://localhost:3000/icon.png" }] },
        ),
      );
      yield* h.claude.emitAndWait(F.toolResult({ toolUseId: "call", isError: false, content: "" }));
      yield* h.finishTurn();
      const item = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "dynamic_tool" ? [e.turnItem] : []))
        .at(-1);
      assert.equal(item?.toolSource?.key, "mcp:weather");
      assert.notInclude(encodeJsonString(item), "localhost");
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The guest CLI reads only its own clean config, so the host's must not shape its options.
  it.effect("never derives a VM thread's options from the host's Claude settings", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-vm-settings-",
      });
      yield* fileSystem.writeFileString(
        path.join(homePath, "settings.json"),
        '{"env":{"ENABLE_TOOL_SEARCH":"auto"}}',
      );
      const launchSettings = path.join(homePath, "launch-settings.json");
      yield* fileSystem.writeFileString(launchSettings, '{"env":{"HOST_CANARY":"host-canary"}}');
      const routed: Array<string | null> = [];
      const h = yield* makeVmHarness({
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          homePath,
          // A host turn would fail on the missing file; a VM turn never reads either.
          launchArgs: `--settings ${launchSettings} --append-system-prompt-file ${path.join(homePath, "missing.md")}`,
        },
        routeModelCatalog: (catalog, cwd) =>
          Effect.sync(() => {
            routed.push(cwd);
            return catalog;
          }),
      });
      yield* h.startTurn("hello");
      const settings = h.claude.latestOptions()?.settings;
      assert.isObject(settings);
      assert.isUndefined(
        typeof settings === "object" ? settings.env?.ENABLE_TOOL_SEARCH : settings,
      );
      assert.notInclude(encodeJsonString(h.claude.latestOptions()), "host-canary");
      assert.deepEqual(routed, []);
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The agent reads uploads from guest copies outside the clone; no host path reaches it.
  it.effect("names guest copies of a VM thread's uploads, and no host file, in its prompt", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vm = yield* FakeVmRuntime;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-vm-home-" });
      for (const name of ["summarize", "review"]) {
        yield* fileSystem.makeDirectory(path.join(homePath, "skills", name), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(homePath, "skills", name, "SKILL.md"),
          `---\nname: ${name}\ndisable-model-invocation: true\n---\nFollow ${name}.\n`,
        );
      }
      const h = yield* makeVmHarness({ settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath } });
      const attachment = fileAttachment(
        "vm-notes-12345678-1234-1234-1234-123456789abc",
        "notes.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        5,
      );
      const hostPath = path.join(h.attachmentsDir, attachmentRelativePath(attachment)!);
      yield* fileSystem.writeFileString(hostPath, "docx!");
      yield* fileSystem.writeFileString(extractedTextPath(hostPath), "notes text");
      yield* h.startTurn("$summarize then $review the notes.", { attachments: [attachment] });

      const guestPath = `/home/agent/.t3/attachments/${attachment.id}/notes.docx`;
      const prompt = encodeJsonString(h.claude.offers()[0]?.message.content);
      assert.include(
        prompt,
        `[Attached file \\"notes.docx\\" is saved at: ${guestPath} (text extracted to: ${guestPath}.txt)]`,
      );
      assert.notInclude(prompt, h.attachmentsDir);
      // The host's skills live in host files; the guest CLI resolves its own.
      assert.notInclude(prompt, homePath);
      const decoder = new TextDecoder();
      const guestFiles = vm.guestFiles(VmId.make(h.threadId));
      assert.equal(decoder.decode(guestFiles.get(guestPath)), "docx!");
      assert.equal(decoder.decode(guestFiles.get(`${guestPath}.txt`)), "notes text");
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // Declining on a host skill would tell the guest which skills the host has.
  it.effect("steers a VM thread's message that names a host-only skill", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-vm-steer-home-",
      });
      const directory = path.join(homePath, "skills", "full-send");
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(directory, "SKILL.md"),
        "---\nname: full-send\n---\nShip it.\n",
      );
      const h = yield* makeVmHarness({ settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath } });
      const turn = yield* h.startTurn("Start the long task.");
      yield* h.steerTurn(turn, "then fix it with $full-send");
      assert.equal(h.claude.offers()[1]?.priority, "next");
      assert.notInclude(encodeJsonString(h.claude.offers()[1]?.message.content), homePath);
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  it.effect("names guest copies of a VM thread's uploads in a steer, and no host file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vm = yield* FakeVmRuntime;
      const h = yield* makeVmHarness();
      const turn = yield* h.startTurn("Start the long task.");
      const attachment = fileAttachment(
        "vm-steer-12345678-1234-1234-1234-123456789abc",
        "log.txt",
        "text/plain",
        4,
      );
      yield* fileSystem.writeFileString(
        path.join(h.attachmentsDir, attachmentRelativePath(attachment)!),
        "log!",
      );
      yield* h.steerTurn(turn, "Also read this log.", { attachments: [attachment] });

      const guestPath = `/home/agent/.t3/attachments/${attachment.id}/log.txt`;
      const prompt = encodeJsonString(h.claude.offers()[1]?.message.content);
      assert.include(prompt, guestPath);
      assert.notInclude(prompt, h.attachmentsDir);
      assert.equal(
        new TextDecoder().decode(vm.guestFiles(VmId.make(h.threadId)).get(guestPath)),
        "log!",
      );
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The proxy adds T3's token per request, so the guest's CLI never holds it, and a rotated
  // token needs no new process.
  it.effect(
    "keeps T3's token out of a VM thread's query, its process through a rotation, and adds servers",
    () =>
      Effect.gen(function* () {
        const liveLists: Array<ReadonlyArray<string>> = [];
        const sent = yield* Queue.unbounded<ReadonlyArray<string>>();
        const h = yield* makeVmHarness({
          query: {
            vm: {
              wake: Effect.succeed(true),
              idle: Effect.void,
              // The first list meets a process that doesn't take it.
              setMcpServers: (servers) =>
                Effect.suspend(() => {
                  const names = Object.keys(servers);
                  Queue.offerUnsafe(sent, names);
                  if (names.includes("slow")) return Effect.never;
                  return liveLists.push(names) === 1
                    ? Effect.fail(
                        new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                          method: "setMcpServers",
                          cause: "unavailable",
                        }),
                      )
                    : Effect.void;
                }),
            },
          },
        });
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const setMcpSession = (authorizationHeader: string, servers = ["docs"]) =>
          mcpSessions.set(
            makeMcpSession(h.threadId, {
              authorizationHeader,
              tools: {
                servers: servers.map((name) => ({
                  name,
                  transport: { type: "stdio", command: "npx", args: ["docs-mcp"], env: [] },
                })),
                disabledSkills: [],
                fingerprint: "a",
              },
            }),
          );
        yield* setMcpSession("Bearer first-claude-token");
        yield* h.startTurn("hello");
        const opened = h.claude.latestOptions();
        assert.deepEqual(opened?.mcpServers, {
          docs: { type: "http", url: "http://mcp.t3.internal/servers/docs" },
          "t3-code": {
            type: "http",
            url: "http://mcp.t3.internal/mcp",
            timeout: ClaudeAdapter.CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
          },
        });
        yield* h.finishTurn();
        yield* setMcpSession("Bearer rotated-claude-token");
        yield* h.startTurn("hello");
        assert.strictEqual(h.claude.latestOptions(), opened);

        // The process takes a changed list as it runs, so it keeps its scheduled wakeup.
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: "toolu_vm_mcp_wakeup",
            name: "ScheduleWakeup",
            input: { delaySeconds: 60, prompt: "check", reason: "wake", noop: false },
          }),
          F.toolResult(
            { toolUseId: "toolu_vm_mcp_wakeup", content: "Scheduled." },
            {
              toolUseResult: {
                scheduledFor: 60_000,
                clampedDelaySeconds: 60,
                wasClamped: false,
              },
            },
          ),
        ]);
        yield* h.finishTurn();
        yield* setMcpSession("Bearer rotated-claude-token", ["docs", "added"]);
        for (const _ of [3, 4, 5]) {
          yield* h.startTurn("hello");
          assert.strictEqual(h.claude.latestOptions(), opened, "the process was replaced");
          yield* h.finishTurn();
        }
        const added = ["docs", "added", "t3-code"];
        assert.deepEqual(liveLists, [added, added]);
        yield* Queue.takeN(sent, 2);

        // Claude reads nothing while a new server connects, so a wake's list waits for its end.
        yield* setMcpSession("Bearer rotated-claude-token", ["slow"]);
        yield* h.claude.emitAndWait(F.init());
        const wake = yield* h
          .startWakeTurn("hello")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* yieldTicks(50);
        assert.equal(yield* Queue.size(sent), 0, "the wake's process got a list");
        yield* Fiber.join(wake);
        const terminals = h.harness.terminals().length;
        yield* h.claude.emitAndWait(
          F.result({ result: "WAKE_DONE", origin: { kind: "task-notification" } }),
        );
        yield* h.awaitTerminal(terminals + 1);
        assert.deepEqual(yield* Queue.take(sent), ["slow", "t3-code"]);

        // A user's turn waits for that list, and Stop ends the wait at once. Once the list has
        // timed out, the next turn sends what is left with every server switched off: T3's own.
        const waiting = yield* h
          .startTurn("hello")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* yieldTicks(50);
        assert.isUndefined(waiting.pollUnsafe());
        yield* Fiber.interrupt(waiting);
        yield* TestClock.adjust("90 seconds");
        yield* setMcpSession("Bearer rotated-claude-token", []);
        yield* h.startTurn("hello");
        assert.strictEqual(h.claude.latestOptions(), opened, "the process was replaced");
        assert.deepEqual(yield* Queue.takeAll(sent), [["t3-code"]]);
      }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The failure list is shown for the whole environment, and the guest names its own servers.
  it.effect("reports a VM thread's MCP startup failures only for servers T3 gave it", () =>
    Effect.gen(function* () {
      const h = yield* makeVmHarness({
        query: {
          mcp: {
            mcpServerStatus: Effect.succeed([
              { name: "docs", status: "failed" },
              { name: "guest-made", status: "needs-auth" },
            ]),
          },
        },
      });
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(
        makeMcpSession(h.threadId, {
          tools: {
            servers: [
              {
                name: "docs",
                transport: { type: "stdio", command: "npx", args: ["docs-mcp"], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "a",
          },
        }),
      );
      yield* h.startTurn("hello");
      yield* h.claude.emitAndWait(
        F.init({
          mcp_servers: [
            { name: "docs", status: "pending" },
            { name: "guest-made", status: "pending" },
          ],
        }),
      );
      yield* h.finishTurn();
      assert.deepEqual(
        (yield* sessions.startupFailures).map(({ name }) => name),
        ["docs"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  // The host's task folder holds its own processes' output; a guest's commands write in the guest.
  it.effect("never tails the host's task output into a VM thread's command", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-vm-task-output-",
      });
      const h = yield* makeVmHarness({ environment: { TMPDIR: tmp } });
      const toolUseId = "toolu_vm_bash";
      const taskId = "vm-bash-task";
      const tasks = path.join(
        tmp,
        `claude-${process.getuid?.()}`,
        "host-project",
        h.claude.sessionId,
        "tasks",
      );
      yield* fileSystem.makeDirectory(tasks, { recursive: true });
      yield* fileSystem.writeFileString(path.join(tasks, `${taskId}.output`), "host output\n");
      yield* h.startTurn("Run the build.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: toolUseId,
          name: "Bash",
          input: { command: "vp run build", description: "Build" },
        }),
        F.taskStarted({
          taskId,
          toolUseId,
          description: "vp run build",
          isBackgrounded: false,
          taskType: "local_bash",
        }),
        F.toolResult(
          { toolUseId, content: "guest output" },
          { toolUseResult: { stdout: "guest output\n", stderr: "", interrupted: false } },
        ),
      ]);
      yield* h.finishTurn("Built.");
      assert.deepEqual(h.harness.eventsOf("command_output.delta"), []);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerVmTest),
    ),
  );

  // Claude's subagent cache TTL comes from the host's settings; the guest's CLI keeps its own.
  it.effect("gives a VM thread's subagent no prompt cache TTL from the host", () =>
    Effect.gen(function* () {
      const h = yield* makeVmHarness({
        environment: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" },
      });
      const parentThreadId = ThreadId.make("thread-claude-vm-parent");
      yield* h.startTurn("hello", {
        appThread: {
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
        },
      });
      assert.isDefined(h.claude.latestOptions());
      assert.isUndefined(h.claude.latestOptions()?.env?.CLAUDE_CODE_PROMPT_CACHE_TTL);
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  const authFailureMessage = Effect.gen(function* () {
    const h = yield* makeVmHarness({ environment: { CLAUDE_CONFIG_DIR: "/var/config/claude" } });
    yield* h.startTurn("Continue.", { attemptId: RunAttemptId.make("attempt-vm-auth-failure") });
    yield* h.claude.emitAll([
      F.assistantError("authentication_failed"),
      F.result({ result: "API Error: 401 Invalid API key.", terminalReason: "api_error" }),
    ]);
    const terminal = yield* h.awaitTerminal(1);
    assert.equal(terminal.status, "failed");
    return terminal.status === "failed" ? terminal.failure.message : "";
  });

  it.effect("sends a VM thread's signed-out user to the host's Claude, not a guest path", () =>
    Effect.gen(function* () {
      const message = yield* authFailureMessage;
      assert.include(message, "this provider's settings");
      assert.include(message, "run `claude auth login`");
      assert.include(message, encodeJsonString("/var/config/claude"));
      assert.notInclude(message, "/workspace");
    }).pipe(Effect.scoped, Effect.provide(layerVmTest)),
  );

  it.effect("names the host command that reaches a sandboxed app's own Claude, VM or not", () =>
    Effect.gen(function* () {
      const message = yield* authFailureMessage;
      assert.include(message, "this provider's settings");
      assert.include(
        message,
        '`flatpak run --command="$HOME/.var/app/org.example.Fork/data/claude/.local/bin/claude" org.example.Fork auth login`',
      );
      assert.notInclude(message, "/workspace");
      assert.notInclude(message, "claude auth login`");
    }).pipe(
      Effect.scoped,
      Effect.provideService(SandboxMode, true),
      Effect.provideService(HostProcess.FlatpakInfo, "[Application]\nname=org.example.Fork\n"),
      Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: "/var/config/claude" }),
      Effect.provide(layerVmTest),
    ),
  );
});
