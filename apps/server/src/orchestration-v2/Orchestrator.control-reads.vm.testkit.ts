import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import {
  adapter,
  layerDatabase,
  layerTest,
  modelSelection,
} from "./Orchestrator.control-reads.test.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const vmProjectId = ProjectId.make("project:vm-refusals");
const createVmThread = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: vmProjectId,
      title: "VM thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3code/vm-thread",
      worktreePath: null,
      isolation: "vm",
      createdBy: "user",
      creationSource: "mobile",
    }),
  );

it.effect.each([
  {
    feature: "Forking",
    command: (threadId: ThreadId) => ({
      type: "thread.fork" as const,
      commandId: CommandId.make("vm:fork"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("thread:vm-fork"),
      sourcePoint: { type: "latest_stable" as const },
      createdBy: "user" as const,
      creationSource: "web" as const,
    }),
  },
  {
    feature: "Side chats",
    command: (threadId: ThreadId) => ({
      type: "thread.fork" as const,
      commandId: CommandId.make("vm:side-chat"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("thread:vm-side-chat"),
      sourcePoint: { type: "latest_stable" as const },
      sideChat: true,
      createdBy: "user" as const,
      creationSource: "web" as const,
    }),
  },
  {
    feature: "Moving a thread to another workspace",
    command: (threadId: ThreadId) => ({
      type: "thread.workspace.move" as const,
      commandId: CommandId.make("vm:move"),
      threadId,
      projectId: vmProjectId,
      worktreePath: "/repo-worktrees/elsewhere",
      expectedProjectId: vmProjectId,
      expectedWorktreePath: null,
    }),
  },
  {
    feature: "A host worktree",
    command: (threadId: ThreadId) => ({
      type: "thread.metadata.update" as const,
      commandId: CommandId.make("vm:bind-worktree"),
      threadId,
      worktreePath: "/repo-worktrees/handoff",
    }),
  },
  {
    feature: "Changing the branch",
    command: (threadId: ThreadId) => ({
      type: "thread.metadata.update" as const,
      commandId: CommandId.make("vm:change-branch"),
      threadId,
      branch: "main",
      expectedBranch: "t3code/vm-thread",
    }),
  },
  {
    feature: "Moving a thread to another project",
    command: (threadId: ThreadId) => ({
      type: "thread.project.adopt-folder" as const,
      commandId: CommandId.make("vm:adopt-folder"),
      threadId,
      projectId: ProjectId.make("project:vm-elsewhere"),
    }),
  },
  {
    feature: "Rewinding",
    command: (threadId: ThreadId) => ({
      type: "checkpoint.rollback" as const,
      commandId: CommandId.make("vm:rewind"),
      threadId,
      scopeId: CheckpointScopeId.make("scope:vm"),
      checkpointId: CheckpointId.make("checkpoint:vm"),
    }),
  },
  {
    feature: "cannot run there",
    command: (threadId: ThreadId) => ({
      type: "provider.switch" as const,
      commandId: CommandId.make("vm:switch"),
      threadId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex_host"), model: "gpt-5.1" },
    }),
  },
  {
    feature: "its workspace is its VM",
    command: (threadId: ThreadId) => ({
      type: "message.dispatch" as const,
      commandId: CommandId.make("vm:root-run"),
      threadId,
      messageId: MessageId.make("message:vm-root-run"),
      text: "Run in the project folder",
      attachments: [],
      dispatchMode: { type: "defer_start" as const, workspaceStrategy: { type: "root" as const } },
      createdBy: "user" as const,
      creationSource: "web" as const,
    }),
  },
])("refuses $feature for a VM thread and leaves it unchanged", ({ feature, command }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:vm-refusals");
    yield* createVmThread(threadId);
    const before = yield* projections.getThreadProjection(threadId);

    const refused = yield* orchestrator.dispatch(command(threadId)).pipe(Effect.flip);

    assert.include(userFacingDispatchErrorMessage(refused) ?? "", feature);
    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(after.thread, before.thread);
    assert.deepEqual(after.runs, []);
    assert.isNull(yield* projections.getThreadShell(ThreadId.make("thread:vm-fork")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks only an empty thread a VM thread, and never a host thread's run as a VM", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:vm-claim");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:vm-claim"),
      threadId,
      projectId: vmProjectId,
      title: "Draft",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const vmRun = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("vm-claim:vm-run"),
      threadId,
      messageId: MessageId.make("message:vm-claim"),
      text: "Start in a VM",
      attachments: [],
      dispatchMode: {
        type: "defer_start" as const,
        workspaceStrategy: { type: "worktree" as const, baseRef: "main", isolation: "vm" as const },
      },
      createdBy: "user" as const,
      creationSource: "web" as const,
    };

    const hostRun = yield* orchestrator.dispatch(vmRun).pipe(Effect.flip);
    assert.include(userFacingDispatchErrorMessage(hostRun) ?? "", "is not a VM thread");
    const notEmpty = yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("vm-claim:without-expected-empty"),
        threadId,
        isolation: "vm",
      })
      .pipe(Effect.flip);
    assert.include(userFacingDispatchErrorMessage(notEmpty) ?? "", "Only a launch");
    assert.notProperty((yield* projections.getThreadProjection(threadId)).thread, "isolation");

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("vm-claim:claim"),
      threadId,
      expectedEmpty: true,
      isolation: "vm",
      branch: "t3code/vm-claim",
    });
    yield* orchestrator.dispatch({ ...vmRun, commandId: CommandId.make("vm-claim:vm-run-2") });

    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.isolation, "vm");
    assert.equal((yield* projections.getThreadShell(threadId))?.isolation, "vm");
    assert.deepEqual(
      projection.runs.map((run) => [run.status, run.workspacePreparation]),
      [["preparing", vmRun.dispatchMode.workspaceStrategy]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { branch: "t3code/vm-ready", status: "starting" },
  { branch: null, status: "queued" },
] as const)(
  "after a VM launch failed, a message to a VM thread with branch $branch is $status",
  ({ branch, status }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:vm-failed-launch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:vm-failed-launch"),
        threadId,
        projectId: vmProjectId,
        title: "VM thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: null,
        isolation: "vm",
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make("message:vm-failed-launch"),
          text: "First",
          attachments: [],
          workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
        },
      });
      const [launched] = (yield* projections.getThreadProjection(threadId)).runs;
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("vm-failed-launch:fail"),
        threadId,
        runId: launched!.id,
        failure: makeProviderFailure({
          cause: "base ref missing",
          message: "Workspace preparation failed",
          class: "validation_error",
          retryable: false,
        }),
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("vm-failed-launch:next"),
        threadId,
        messageId: MessageId.make("message:vm-failed-launch:next"),
        text: "Second",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const runs = (yield* projections.getThreadProjection(threadId)).runs;
      assert.deepEqual(
        runs.map((run) => run.status),
        ["failed", status],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "control-reads-vm" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer: layerDatabase,
              runEffectWorker: false,
              providerInstances: {
                getInstance: () =>
                  Effect.succeed({
                    snapshot: {
                      getSnapshot: Effect.succeed({ supportsVmIsolation: true } as ServerProvider),
                    },
                  } as ProviderInstance),
              },
            },
          ),
          WorktreeSetupTracker.layer,
        ),
      ),
    ),
);
