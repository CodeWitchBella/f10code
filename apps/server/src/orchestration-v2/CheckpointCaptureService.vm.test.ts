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

const layerProjectionStoreTest = Layer.mergeAll(
  ThreadCommandExecutor.layer,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const layerNoTrackedFolders = Layer.merge(
  NodeServices.layer,
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

const threadId = ThreadId.make("thread:checkpoint-capture-delegated");
const projectId = ProjectId.make("project:checkpoint-capture-delegated");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} as const;

it.layer(layerProjectionStoreTest)("CheckpointCaptureServiceV2", (it) => {
  // Side chats share their parent's worktree; a VM thread's workspace is in its guest.
  it.effect.each<"side-chat" | "vm">(["vm"])(
    "completes a %s run with a missing checkpoint and never touches git",
    (kind) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const sideChatThreadId = ThreadId.make(`thread:checkpoint-capture-${kind}`);
        const sideChatRunId = RunId.make(`run:checkpoint-capture-${kind}`);
        const sideChatScopeId = CheckpointScopeId.make(`scope:checkpoint-capture-${kind}`);
        const sideChatRootNodeId = NodeId.make(`node:checkpoint-capture-${kind}-root`);
        const sideChatProviderThreadId = ProviderThreadId.make(
          `provider-thread:checkpoint-capture-${kind}`,
        );
        const event = { threadId: sideChatThreadId, occurredAt: now };
        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:thread`),
            type: "thread.created",
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: sideChatThreadId,
              projectId,
              title: "Side chat",
              providerInstanceId,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeProviderThreadId: null,
              ...(kind === "side-chat"
                ? {
                    branch: null,
                    worktreePath: "/repo",
                    lineage: {
                      parentThreadId: threadId,
                      relationshipToParent: "fork",
                      rootThreadId: threadId,
                      sideChat: true,
                    },
                  }
                : {
                    branch: "t3code/vm-thread",
                    worktreePath: null,
                    isolation: "vm",
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: sideChatThreadId,
                    },
                  }),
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
            id: EventId.make(`event:checkpoint-capture-${kind}:provider-thread`),
            type: "provider-thread.updated",
            driver,
            providerInstanceId,
            payload: {
              id: sideChatProviderThreadId,
              driver,
              providerInstanceId,
              providerSessionId: null,
              appThreadId: sideChatThreadId,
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
            id: EventId.make(`event:checkpoint-capture-${kind}:run`),
            type: "run.updated",
            runId: sideChatRunId,
            payload: {
              id: sideChatRunId,
              threadId: sideChatThreadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: sideChatProviderThreadId,
              userMessageId: MessageId.make("message:checkpoint-capture-side-chat"),
              rootNodeId: sideChatRootNodeId,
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
            id: EventId.make(`event:checkpoint-capture-${kind}:node`),
            type: "node.updated",
            runId: sideChatRunId,
            nodeId: sideChatRootNodeId,
            payload: {
              id: sideChatRootNodeId,
              threadId: sideChatThreadId,
              runId: sideChatRunId,
              parentNodeId: null,
              rootNodeId: sideChatRootNodeId,
              kind: "root_turn",
              status: "waiting",
              countsForRun: true,
              providerThreadId: sideChatProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: sideChatScopeId,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:scope`),
            type: "checkpoint-scope.created",
            runId: sideChatRunId,
            nodeId: sideChatRootNodeId,
            payload: {
              id: sideChatScopeId,
              threadId: sideChatThreadId,
              runId: sideChatRunId,
              nodeId: sideChatRootNodeId,
              parentScopeId: null,
              providerThreadId: sideChatProviderThreadId,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: "/repo",
              createdAt: now,
            },
          },
        ];
        yield* Effect.forEach(events, (candidate) => projectionStore.apply(candidate));
        const gitUnavailable = () => Effect.die("side chats must not snapshot the shared worktree");
        const layerCapture = CheckpointCaptureService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              CheckpointService.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    IdAllocator.layer,
                    NodeCrypto.layer,
                    layerNoTrackedFolders,
                    Layer.mock(CheckpointStore.CheckpointStore)({
                      isGitRepository: gitUnavailable,
                      captureCheckpoint: gitUnavailable,
                      hasCheckpointRef: gitUnavailable,
                    }),
                  ),
                ),
              ),
              Layer.mock(EventSink.EventSinkV2)({
                commitCommand: (input) =>
                  Effect.forEach(input.events, (committed) =>
                    projectionStore.apply(committed),
                  ).pipe(Effect.as({ committed: true } as never), Effect.orDie),
              }),
            ),
          ),
        );

        yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
          service.execute({
            threadId: sideChatThreadId,
            runId: sideChatRunId,
            scopeId: sideChatScopeId,
          }),
        ).pipe(Effect.provide(layerCapture));

        const { checkpoints, runs, turnItems } = yield* projectionStore.getThreadRecords(
          sideChatThreadId,
          ["runs", "checkpoints", "turnItems"],
        );
        assert.equal(runs[0]?.status, "completed");
        const checkpoint = checkpoints.find((candidate) => candidate.id === runs[0]?.checkpointId);
        assert.equal(checkpoint?.status, "missing");
        assert.isFalse(turnItems.some((item) => item.type === "checkpoint"));
      }),
  );
});
