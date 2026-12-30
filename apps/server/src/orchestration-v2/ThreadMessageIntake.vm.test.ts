import * as DocumentText from "../provider/DocumentText.ts";
// oxlint-disable effecttsgo/node-builtin-import -- attachments are written straight into the server's folder, as an upload leaves them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { VmTaskAccess } from "../vm/VmTaskAccess.ts";
import * as VmThreadWorkspace from "../vm/VmThreadWorkspace.ts";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(Layer.succeed(VmTaskAccess, { changing: (change) => change })),
);

/** The real thread service, whose dispatch only records what intake hands it. */
const layerRecordingThreads = (captured: Array<OrchestrationV2ServerCommand>) => {
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake-vm" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  return Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
      ...real,
      dispatch: (command: OrchestrationV2ServerCommand) =>
        Effect.suspend(() => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        }),
    })),
  ).pipe(Layer.provideMerge(layerRuntime));
};

// A VM thread's agent reads the file from a guest copy outside its clone; the answer names only that.
it.effect("copies a VM thread's question uploads into its VM and answers with guest paths", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const vm = yield* FakeVmRuntime;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const threadId = ThreadId.make("thread-vm-answer");
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          threadCreatedEvent(
            "intake:vm-answer:thread",
            makeThread(threadId, now, { isolation: "vm" }),
            now,
          ),
        ],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-vm"),
        threadId,
        requestId: RuntimeRequestId.make("request-vm"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(layerRecordingThreads(captured)));
    const command = captured[0];
    if (command?.type !== "runtime-request.respond") throw new Error("expected a response");
    const claimed = command.attachmentsByQuestionId?.q?.[0];
    const guestPath = `/home/agent/.t3/attachments/${claimed?.id}/screen.png`;
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(guestPath)}`,
    ]);
    expect(Buffer.from(vm.guestFiles(VmId.make(threadId)).get(guestPath) ?? [])).toEqual(
      Buffer.from([1, 2, 3]),
    );
  }).pipe(
    Effect.provide(
      VmThreadWorkspace.layer.pipe(
        Layer.provideMerge(VmRuntimeFake.layer()),
        Layer.provideMerge(layerIntakeTest),
      ),
    ),
  ),
);

it.effect("changes a thread's MCP servers only after what the settings took from VMs", () =>
  Effect.gen(function* () {
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* dispatchCommand({
      type: "thread.tool-overrides.set",
      commandId: CommandId.make("tools"),
      threadId: ThreadId.make("thread-tools"),
      toolOverrides: {},
    }).pipe(
      Effect.provideService(VmTaskAccess, { changing: () => Effect.die("held") }),
      Effect.exit,
      Effect.provide(layerRecordingThreads(captured)),
    );
    expect(captured).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed uploads when a VM launch is refused", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const projectId = ProjectId.make("project-vm-refused");
    const refused = yield* ThreadMessageIntake.launchThread({
      commandId: CommandId.make("launch-vm-refused"),
      threadId: ThreadId.make("thread-vm-refused"),
      projectId,
      title: "VM thread",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
      initialMessage: {
        text: "Look at this",
        attachments: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        // Only the launch service: the rest keeps this test's server folder.
        Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          ThreadLaunchService.ThreadLaunchService,
        ).pipe(
          Layer.provide(
            makeMcpTestBaseLayer({ prefix: "t3-vm-refused-launch-", hostThreads: false }).pipe(
              Layer.provide(
                VmRuntimeFake.layer({ availability: { available: false } }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
              ),
            ),
          ),
        ),
      ),
      Effect.flip,
    );
    expect(refused._tag).toBe("ThreadLaunchVmUnavailableError");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-vm-refused-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);
