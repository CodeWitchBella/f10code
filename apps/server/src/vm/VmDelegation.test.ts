import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  VmId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmBranches from "./VmBranches.ts";
import * as VmDelegation from "./VmDelegation.ts";

const START = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const PARENT = ThreadId.make("parent");
const CHILD = ThreadId.make("child");

const member = (id: ThreadId, parentThreadId: ThreadId) =>
  makeThread(id, START, {
    isolation: "vm",
    vmId: VmId.make(PARENT),
    creationSource: "mcp",
    lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: PARENT },
  });
const parent = makeThread(PARENT, START, { isolation: "vm" });
const child = member(CHILD, PARENT);
const grandchild = member(ThreadId.make("grandchild"), CHILD);

const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provide(layerDatabase));

const layerBranches = VmBranches.layer.pipe(
  Layer.provide(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-delegation-" })),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("counts what a whole VM delegates, whichever of its threads asks", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const delegation = yield* VmDelegation.VmDelegation;
    for (const thread of [parent, child, grandchild]) {
      yield* projections.apply(threadCreatedEvent(`created:${thread.id}`, thread));
    }
    const setTask = (
      threadId: ThreadId,
      index: number,
      status: OrchestrationV2Subagent["status"],
    ) =>
      projections.apply({
        id: EventId.make(`task:${threadId}:${index}:${status}`),
        type: "subagent.updated",
        threadId,
        occurredAt: START,
        payload: {
          id: NodeId.make(`task:${threadId}:${index}`),
          threadId,
          runId: null,
          parentNodeId: NodeId.make(`parent-node:${threadId}`),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "task",
          title: null,
          model: null,
          status,
          result: null,
          startedAt: START,
          completedAt: null,
          updatedAt: START,
        },
      });
    const ask = (thread: OrchestrationV2AppThread, what: "task" | "follow-up") =>
      delegation
        .admit(thread, what, Effect.succeed("started"))
        .pipe(
          Effect.catchTags({ VmDelegationRefusedError: ({ reason }) => Effect.succeed(reason) }),
        );
    yield* TestClock.setTime(DateTime.toEpochMillis(START));

    expect(yield* ask(child, "task")).toBe("started");
    expect(yield* ask(grandchild, "task")).toBe("depth");
    expect(yield* ask(grandchild, "follow-up")).toBe("started");

    // 4096 MiB leaves room for three.
    yield* setTask(PARENT, 0, "running");
    yield* setTask(PARENT, 1, "running");
    expect(yield* ask(parent, "task")).toBe("started");
    yield* setTask(CHILD, 0, "running");
    expect(yield* ask(parent, "task")).toBe("running");
    expect(yield* ask(child, "task")).toBe("running");
    expect(yield* ask(parent, "follow-up")).toBe("running");

    for (let index = 0; index < 15; index += 1) {
      yield* setTask(PARENT, index, "completed");
      yield* setTask(CHILD, index, "completed");
    }
    expect(yield* ask(parent, "task")).toBe("rate");
    yield* TestClock.adjust("61 minutes");
    expect(yield* ask(parent, "task")).toBe("started");
  }).pipe(
    Effect.provide(
      VmDelegation.layer.pipe(
        Layer.provide(layerBranches),
        Layer.provide(ServerSettings.layerTest({ vm: { memoryMib: 4096 } })),
        Layer.provideMerge(layerStores),
      ),
    ),
  ),
);
