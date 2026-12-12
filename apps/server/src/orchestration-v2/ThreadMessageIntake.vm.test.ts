import * as DocumentText from "../provider/DocumentText.ts";
// oxlint-disable effecttsgo/node-builtin-import -- attachments are written straight into the server's folder, as an upload leaves them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import { ThreadLaunchVmUnavailableError } from "./ThreadLaunchVmErrors.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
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
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-vm"),
      threadId,
      requestId: RuntimeRequestId.make("request-vm"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: layerFailingDispatchHandler(captured),
          getThreadRecords: () =>
            Effect.succeed({
              thread: { isolation: "vm" },
              runtimeRequests: [],
            } as unknown as Effect.Success<
              ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
            >),
        }),
      ),
      Effect.result,
    );
    const command = captured[0];
    if (command?.type !== "runtime-request.respond") throw new Error("expected a response");
    const claimed = command.attachmentsByQuestionId?.q?.[0];
    const guestPath = `/home/agent/.t3/attachments/${claimed?.id}/screen.png`;
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(guestPath)}`,
    ]);
    expect(Buffer.from(vm.guestFiles(threadId).get(guestPath) ?? [])).toEqual(
      Buffer.from([1, 2, 3]),
    );
  }).pipe(
    Effect.provide(
      Layer.merge(layerIntakeTest, VmRuntimeFake.layer().pipe(Layer.provide(NodeServices.layer))),
    ),
  ),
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
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: () => Effect.fail(new ThreadLaunchVmUnavailableError({ projectId })),
        }),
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
