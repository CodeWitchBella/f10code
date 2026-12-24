import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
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

        assert.deepInclude(yield* vm.calls, { type: "delete", threadId });
        assert.isFalse(yield* fileSystem.exists(mirror));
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

        const calls = (yield* vm.calls).filter((call) => threadIds.includes(call.threadId));
        assert.deepEqual(calls, [{ type: "stop", threadId: vmThreadId }]);
      }),
    );
  },
);
