import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, ProjectId, ThreadId, VmId } from "@t3tools/contracts";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { claimedVmMember, vmIdOf, vmRecordOf, withVmAccess } from "../vm/VmMembers.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { layerProjectDeletionTest, modelSelection } from "./runtimeLayer.test.ts";

// Suspended: `layerProjectDeletionTest` is not yet initialized while runtimeLayer.test.ts imports this module.
it.layer(Layer.suspend(() => layerProjectDeletionTest))(
  "project deletion during thread commands",
  (it) => {
    it.effect("deleting a VM thread deletes its VM and its transcript mirror", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        const vm = yield* FakeVmRuntime;
        const threadId = ThreadId.make("vm-cleanup-thread");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("vm-cleanup-create"),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make("vm-cleanup-project"),
          title: "VM thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "t3/vm-cleanup",
          worktreePath: null,
          isolation: "vm",
        });
        const mirror = path.join(baseDir, "vm", "mirrors", threadId);
        yield* fileSystem.makeDirectory(path.join(mirror, "projects"), { recursive: true });

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("vm-cleanup-delete"),
          threadId,
        });
        yield* worker.drain();

        assert.deepInclude(yield* vm.calls, { type: "delete", vmId: VmId.make(threadId) });
        assert.isFalse(yield* fileSystem.exists(mirror));
      }),
    );

    it.effect("a VM several threads work in goes with the last of them, and stays closed", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const vm = yield* FakeVmRuntime;
        const projectId = ProjectId.make("vm-shared-project");
        const first = ThreadId.make("vm-shared-first");
        const second = ThreadId.make("vm-shared-second");
        const outside = ThreadId.make("vm-shared-outside");
        const vmId = VmId.make(first);
        const create = (
          threadId: ThreadId,
          options: { readonly projectId?: ProjectId; readonly branch?: string; vmId?: VmId } = {},
        ) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`vm-shared-create:${threadId}:${JSON.stringify(options)}`),
            createdBy: "agent",
            creationSource: "server",
            threadId,
            projectId,
            title: "VM thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "t3/vm-shared",
            worktreePath: null,
            isolation: "vm",
            ...options,
          });
        const remove = (threadId: ThreadId) =>
          orchestrator
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`vm-shared-delete:${threadId}`),
              threadId,
            })
            .pipe(Effect.andThen(worker.drain()));
        const deletions = vm.calls.pipe(
          Effect.map((calls) =>
            calls.filter((call) => call.type === "delete" && call.vmId === vmId),
          ),
        );

        yield* create(first);
        yield* create(outside);
        for (const refused of [
          { projectId: ProjectId.make("vm-shared-other-project"), vmId },
          { branch: "t3/other", vmId },
          { vmId: VmId.make("vm-shared-unknown") },
        ]) {
          yield* create(second, refused).pipe(Effect.flip);
        }
        yield* create(second, { vmId });

        // A native subagent's thread ends without its parent's VM.
        const subagent = ThreadId.make("vm-shared-subagent");
        // One from before native subagents named their VM, and one it starts now.
        const older = ThreadId.make("vm-shared-older-subagent");
        const nested = ThreadId.make("vm-shared-nested-subagent");
        const now = yield* DateTime.now;
        const subagentThread = (id: ThreadId, parentThreadId: ThreadId, ownVmId?: VmId) =>
          makeThread(id, now, {
            projectId,
            creationSource: "provider",
            isolation: "vm",
            ...(ownVmId === undefined ? {} : { vmId: ownVmId }),
            lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: first },
          });
        const olderThread = subagentThread(older, second);
        const threads = [
          subagentThread(subagent, second, vmId),
          olderThread,
          makeSubagentChildThread({
            parentThread: olderThread,
            childThreadId: nested,
            parentNodeId: NodeId.make("node:vm-shared-nested"),
            activeProviderThreadId: null,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            title: "Nested",
            now,
            createdBy: "agent",
            creationSource: "provider",
          }),
        ];
        yield* (yield* EventSink.EventSinkV2).write({
          events: threads.map((thread) => threadCreatedEvent(`${thread.id}-created`, thread, now)),
        });
        for (const { id } of threads) {
          assert.equal(yield* vmIdOf(id), vmId);
          assert.equal((yield* vmRecordOf(id))?.id, first);
        }
        assert.isUndefined(yield* claimedVmMember(vmId, subagent));
        yield* remove(subagent);
        assert.deepEqual(yield* deletions, []);

        assert.equal(yield* claimedVmMember(vmId, undefined), first);
        assert.equal(yield* claimedVmMember(vmId, second), second);
        // Whatever a guest claims, its requests never count as a thread outside its VM.
        for (const claim of [outside, "vm-shared-unknown", ""]) {
          assert.isUndefined(yield* claimedVmMember(vmId, claim));
        }

        yield* remove(first);
        assert.deepEqual(yield* deletions, []);
        assert.equal(yield* claimedVmMember(vmId, undefined), second);
        assert.isUndefined(yield* claimedVmMember(vmId, first));
        // The access stays with the deleted thread's record, which stays deleted.
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-shared-access"),
          threadId: first,
          change: { network: { "registry.npmjs.org": false } },
        });
        const member = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(second);
        assert.isUndefined(member.vmAccess);
        assert.deepEqual((yield* withVmAccess(member)).vmAccess, {
          network: { "registry.npmjs.org": false },
        });
        assert.isNull(yield* orchestrator.getThreadShell(first));

        yield* remove(second);
        assert.lengthOf(yield* deletions, 1);
        yield* create(ThreadId.make("vm-shared-late"), { vmId }).pipe(Effect.flip);
      }),
    );

    it.effect("archiving a VM thread stops its VM unless it is unarchived first", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const vm = yield* FakeVmRuntime;
        const vmThreadId = ThreadId.make("vm-archive-thread");
        const unarchivedThreadId = ThreadId.make("vm-archive-unarchived-thread");
        const hostThreadId = ThreadId.make("vm-archive-host-thread");
        const threadIds = [vmThreadId, unarchivedThreadId, hostThreadId];
        for (const threadId of threadIds) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`vm-archive-create:${threadId}`),
            createdBy: "user",
            creationSource: "web",
            threadId,
            projectId: ProjectId.make("vm-archive-project"),
            title: "Archived thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: `t3/${threadId}`,
            worktreePath: null,
            ...(threadId === hostThreadId ? {} : { isolation: "vm" as const }),
          });
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`vm-archive:${threadId}`),
            threadId,
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("vm-unarchive"),
          threadId: unarchivedThreadId,
        });
        yield* worker.drain();

        const calls = (yield* vm.calls).filter((call) =>
          threadIds.includes(ThreadId.make(call.vmId)),
        );
        assert.deepEqual(calls, [{ type: "stop", vmId: VmId.make(vmThreadId) }]);
      }),
    );
  },
);
