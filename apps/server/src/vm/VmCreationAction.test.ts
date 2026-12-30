import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeVmCreationAction } from "./VmCreationAction.ts";
import * as VmThreadWorkspace from "./VmThreadWorkspace.ts";

const threadId = ThreadId.make("thread-vm");
const vmId = VmId.make(threadId);
const projectId = ProjectId.make("project");
const script = {
  id: "install",
  name: "Install",
  command: "vp i",
  icon: "configure" as const,
  runOnWorktreeCreate: true,
};

it.effect("runs the action on creation once per disk, and again until the agent may start", () => {
  let runs = 0;
  let async = false;
  let exitCode: number | null = 0;
  let hangs: Deferred.Deferred<void> | undefined;
  const layer = Layer.mergeAll(
    VmThreadWorkspace.layer,
    WorktreeSetupTracker.layer,
    ServerSettings.layerTest(),
    ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () =>
        Effect.sync(() => {
          runs += 1;
          return {
            status: "started" as const,
            scriptId: script.id,
            scriptName: script.name,
            scriptCommand: script.command,
            terminalId: "setup-install",
            cwd: "/workspace",
            async,
            completion:
              hangs === undefined
                ? Effect.succeed({ exitCode, durationMs: 1 })
                : Deferred.succeed(hangs, undefined).pipe(Effect.andThen(Effect.never)),
          };
        }),
    }),
  ).pipe(
    Layer.provideMerge(VmRuntimeFake.layer()),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-creation-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    const runtime = yield* VmRuntime;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const creationAction = yield* makeVmCreationAction();
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    yield* (yield* ProjectStore.ProjectStoreV2).apply({
      sequence: 1,
      eventId: EventId.make("project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: nowIso,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: "/repo",
        defaultModelSelection: null,
        scripts: [script],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    });
    const thread = makeThread(threadId, now, {
      projectId,
      isolation: "vm",
      branch: "t3/vm",
    });
    const startTurn = Effect.gen(function* () {
      const pending = yield* creationAction.pending(thread);
      if (pending === undefined) return "nothing to run";
      const result = yield* Effect.result(pending.run);
      return result._tag === "Success" ? "agent starts" : result.failure._tag;
    });

    exitCode = 3;
    assert.equal(yield* startTurn, "VmCreationActionFailedError");
    // The VM or the server stopped in the middle of it.
    exitCode = null;
    assert.equal(yield* startTurn, "VmCreationActionFailedError");
    hangs = yield* Deferred.make<void>();
    const cancelled = yield* Effect.forkChild(startTurn);
    yield* Deferred.await(hangs);
    assert.isTrue(yield* tracker.cancel(threadId));
    assert.equal(yield* Fiber.join(cancelled), "VmCreationActionCancelledError");
    hangs = undefined;
    exitCode = 0;
    assert.equal(yield* startTurn, "agent starts");
    assert.equal(runs, 4);

    yield* runtime.stop(vmId);
    yield* runtime.ensure(vmId);
    assert.equal(yield* startTurn, "nothing to run");

    // One the agent doesn't wait for has had its run, however it ended.
    yield* runtime.delete(vmId);
    async = true;
    exitCode = 1;
    assert.equal(yield* startTurn, "agent starts");
    yield* tracker.stream({ threadId }).pipe(
      Stream.takeUntil((snapshot) => snapshot?.phase === "done"),
      Stream.runDrain,
    );
    assert.equal(yield* startTurn, "nothing to run");
    assert.equal(runs, 5);

    // Work done without an action isn't given one that the project gets later.
    yield* runtime.delete(vmId);
    yield* runtime.ensure(vmId);
    yield* creationAction.passedOver(thread);
    assert.equal(yield* startTurn, "nothing to run");
  }).pipe(Effect.scoped, Effect.provide(layer));
});
