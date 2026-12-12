import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { vmCheckpointCwd } from "../vm/VmCheckpointStore.ts";

const layerProjectionStoreTest = Layer.mergeAll(
  ThreadCommandExecutor.layer,
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
).pipe(Layer.provideMerge(NodeCrypto.layer));

const layerNoTrackedFolders = Layer.merge(
  NodeServices.layer,
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

const projectId = ProjectId.make("project:checkpoint-capture-delegated");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} as const;

it.layer(layerProjectionStoreTest)("CheckpointCaptureServiceV2", (it) => {
  it.effect("captures a VM run in its guest and never in the host folder", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:checkpoint-capture-vm`);
      const runId = RunId.make(`run:checkpoint-capture-vm`);
      const scopeId = CheckpointScopeId.make(`scope:checkpoint-capture-vm`);
      const rootNodeId = NodeId.make(`node:checkpoint-capture-vm-root`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:checkpoint-capture-vm`);
      const event = { threadId: threadId, occurredAt: now };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...event,
          id: EventId.make(`event:checkpoint-capture-vm:thread`),
          type: "thread.created",
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Side chat",
            providerInstanceId,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            activeProviderThreadId: null,
            branch: "t3code/vm-thread",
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
        },
        {
          ...event,
          id: EventId.make(`event:checkpoint-capture-vm:provider-thread`),
          type: "provider-thread.updated",
          driver,
          providerInstanceId,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          ...event,
          id: EventId.make(`event:checkpoint-capture-vm:run`),
          type: "run.updated",
          runId: runId,
          payload: {
            id: runId,
            threadId: threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: providerThreadId,
            userMessageId: MessageId.make("message:checkpoint-capture-side-chat"),
            rootNodeId: rootNodeId,
            activeAttemptId: null,
            status: "waiting",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          ...event,
          id: EventId.make(`event:checkpoint-capture-vm:node`),
          type: "node.updated",
          runId: runId,
          nodeId: rootNodeId,
          payload: {
            id: rootNodeId,
            threadId: threadId,
            runId: runId,
            parentNodeId: null,
            rootNodeId: rootNodeId,
            kind: "root_turn",
            status: "waiting",
            countsForRun: true,
            providerThreadId: providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: scopeId,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          ...event,
          id: EventId.make(`event:checkpoint-capture-vm:scope`),
          type: "checkpoint-scope.created",
          runId: runId,
          nodeId: rootNodeId,
          payload: {
            id: scopeId,
            threadId: threadId,
            runId: runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId: providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/repo",
            createdAt: now,
          },
        },
      ];
      yield* Effect.forEach(events, (candidate) => projectionStore.apply(candidate));
      const guestCwd = vmCheckpointCwd(threadId);
      const cwds: Array<string> = [];
      const inGuest = <A>(cwd: string, result: A) => {
        cwds.push(cwd);
        return Effect.succeed(result);
      };
      const layerCapture = CheckpointCaptureService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            CheckpointService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  IdAllocator.layer,
                  layerNoTrackedFolders,
                  Layer.mock(CheckpointStore.CheckpointStore)({
                    isGitRepository: (cwd) => inGuest(cwd, true),
                    hasCheckpointRef: (input) => inGuest(input.cwd, true),
                    captureCheckpoint: (input) =>
                      inGuest(input.cwd, {
                        from: "a".repeat(40),
                        to: "b".repeat(40),
                        fromCapturedAt: "1",
                        startHead: "c".repeat(40),
                        endHead: "c".repeat(40),
                        unchanged: false,
                      }),
                    diffCheckpoints: (input) => inGuest(input.cwd, "3\t1\tsrc/app.ts\0"),
                    listAuthoredPaths: (input) => inGuest(input.cwd, null),
                  }),
                ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
              ),
            ),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: (input) =>
                Effect.forEach(input.events, (committed) => projectionStore.apply(committed)).pipe(
                  Effect.as({ committed: true } as never),
                  Effect.orDie,
                ),
            }),
          ),
        ),
      );

      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({
          threadId: threadId,
          runId: runId,
          scopeId: scopeId,
        }),
      ).pipe(Effect.provide(layerCapture));

      const { checkpoints, runs, turnItems } = yield* projectionStore.getThreadRecords(threadId, [
        "runs",
        "checkpoints",
        "turnItems",
      ]);
      assert.equal(runs[0]?.status, "completed");
      const checkpoint = checkpoints.find((candidate) => candidate.id === runs[0]?.checkpointId);
      assert.equal(checkpoint?.status, "ready");
      assert.deepEqual(
        checkpoint?.files.map((file) => file.path),
        ["src/app.ts"],
      );
      assert.isTrue(turnItems.some((item) => item.type === "checkpoint"));
      assert.isNotEmpty(cwds);
      assert.isTrue(cwds.every((cwd) => cwd === guestCwd));
    }),
  );
});
