import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { VmId, type VmTaskLimitWishes } from "@t3tools/contracts/vm";
import type { VmTaskLimitAnswerInput } from "@t3tools/contracts/vmTaskLimitRequest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmTaskLimitRequests from "./VmTaskLimitRequests.ts";
import * as VmTaskRaises from "./VmTaskRaises.ts";

const START = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");
const inVm = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(ThreadId.make(id), START, { isolation: "vm", ...overrides });
const thread = inVm("thread");
const VM = VmId.make(thread.id);
const task = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  inVm(id, {
    creationSource: "mcp",
    lineage: {
      parentThreadId: thread.id,
      relationshipToParent: "subagent",
      rootThreadId: thread.id,
    },
    ...overrides,
  });
const member = task("member", { vmId: VM });
const elsewhere = task("elsewhere");

type Recorded = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "vm_task_limit_request.record" }
>;
const record = Effect.fnUntraced(function* (command: Recorded) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const event = {
    id: EventId.make(`${command.turnItemId}:${command.limitStatus}`),
    type: "turn-item.updated" as const,
    threadId: command.threadId,
    runId: command.runId,
    nodeId: command.nodeId,
    occurredAt: START,
    payload: {
      id: command.turnItemId,
      threadId: command.threadId,
      runId: command.runId,
      nodeId: command.nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: command.limitStatus === "pending" ? ("waiting" as const) : ("completed" as const),
      title: null,
      startedAt: START,
      completedAt: null,
      updatedAt: START,
      type: "vm_task_limit_request" as const,
      limits: command.limits,
      reason: command.reason,
      limitStatus: command.limitStatus,
      ...(command.allowed === undefined ? {} : { allowed: command.allowed }),
    },
  };
  yield* projections.apply(event);
  return event;
});

/** `answered` runs before an answer is recorded; its failure is the orchestrator's. */
const layerTest = (
  answered: Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error,
    ProjectionStore.ProjectionStoreV2
  > = Effect.void,
) =>
  VmTaskLimitRequests.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return ThreadManagement.ThreadManagementService.of({
            getThreadRecords: projections.getThreadRecords,
            dispatch: (command: OrchestrationV2ServerCommand) =>
              answered.pipe(
                Effect.andThen(record(command as Recorded)),
                Effect.map((event) => ({ sequence: 1, storedEvents: [{ sequence: 1, event }] })),
                Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
              ),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]);
        }),
      ),
    ),
    Layer.provideMerge(VmTaskRaises.layer),
    Layer.provide(ServerSettings.layerTest({ vmRunningTasks: 4, vmTaskStartsPerHour: 20 })),
    Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provide(SqlitePersistence.layerMemory),
  );

const setUp = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const each of [thread, member, elsewhere]) {
    yield* projections.apply(threadCreatedEvent(`created:${each.id}`, each));
    yield* projections.apply(
      runEvent(
        `run:${each.id}`,
        "run.created",
        makeRun(each.id, RunId.make(`run:${each.id}`), START, { status: "running" }),
      ),
    );
  }
  yield* TestClock.setTime(DateTime.toEpochMillis(START));
});
const requests = VmTaskLimitRequests.VmTaskLimitRequests;
type Outcome = "allowed" | "declined" | "cancelled" | "timed_out";
const ask = (
  asking: OrchestrationV2AppThread,
  wishes: { readonly running?: number; readonly startsPerHour?: number },
  open: (limits: VmTaskLimitWishes) => Effect.Effect<Outcome>,
) =>
  Effect.flatMap(requests, (service) => service.ask(asking, wishes, open)).pipe(
    Effect.catchTags({
      VmTaskLimitRefusedError: ({ reason }) => Effect.succeed({ status: reason, limits: null }),
    }),
  );
const closed = () => Effect.succeed("cancelled" as const);
const cardOf = (asking: OrchestrationV2AppThread, number = 1) =>
  TurnItemId.make(`card:${asking.id}:${number}`);
const openCard = (asking: OrchestrationV2AppThread, limits: VmTaskLimitWishes, number = 1) =>
  record({
    type: "vm_task_limit_request.record",
    threadId: asking.id,
    runId: RunId.make(`run:${asking.id}`),
    nodeId: NodeId.make(`node:${asking.id}`),
    turnItemId: cardOf(asking, number),
    limits,
    reason: "",
    limitStatus: "pending",
  } as unknown as Recorded);
const answer = (
  asking: OrchestrationV2AppThread,
  reply: VmTaskLimitAnswerInput["answer"],
  number = 1,
) =>
  Effect.flatMap(requests, (service) =>
    service.answer({ threadId: asking.id, turnItemId: cardOf(asking, number), answer: reply }),
  ).pipe(
    Effect.as("answered"),
    Effect.catchTags({ VmTaskLimitRequestError: ({ reason }) => Effect.succeed(reason) }),
  );
const raised = Effect.flatMap(VmTaskRaises.VmTaskRaises, (raises) => raises.get(VM));

it.effect("asks only for what the limits don't allow yet, one card at a time", () =>
  Effect.gen(function* () {
    yield* setUp;
    expect(yield* ask(thread, { running: 4 }, () => Effect.die("no card"))).toEqual({
      status: "already_allowed",
      limits: { depth: expect.any(Number), running: 4, startsPerHour: 20, vms: expect.any(Number) },
    });

    const opened = yield* Deferred.make<VmTaskLimitWishes>();
    const waiting = yield* ask(thread, { running: 12, startsPerHour: 20 }, (limits) =>
      Deferred.succeed(opened, limits).pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    // The current value is the server's, and a limit that is high enough isn't asked about.
    expect(yield* Deferred.await(opened)).toEqual({ running: { current: 4, requested: 12 } });
    const beside = yield* Effect.all(
      Array.from({ length: 5 }, () => ask(member, { running: 9 }, closed)),
      { concurrency: "unbounded" },
    );
    expect(beside.map(({ status }) => status)).toEqual(Array.from({ length: 5 }, () => "open"));
    yield* Fiber.interrupt(waiting);

    // The hour's cards are for the VMs of a tree together.
    for (const asking of [member, elsewhere, thread, elsewhere]) {
      expect((yield* ask(asking, { running: 9 }, closed)).status).toBe("cancelled");
    }
    expect((yield* ask(elsewhere, { startsPerHour: 99 }, closed)).status).toBe("rate");
  }).pipe(Effect.provide(layerTest())),
);

it.effect("raises what the user allowed for the whole tree, and nothing the card didn't ask", () =>
  Effect.gen(function* () {
    yield* setUp;
    yield* openCard(elsewhere, { running: { current: 4, requested: 12 } });
    // No more than holds already; the card stays open.
    expect(yield* answer(elsewhere, { type: "allow", running: 4 })).toBe("not_raised");
    expect(yield* answer(elsewhere, { type: "allow", startsPerHour: "unlimited" })).toBe(
      "not_raised",
    );
    expect(yield* raised).toEqual({});
    const twice = yield* Effect.all(
      [
        answer(elsewhere, { type: "allow", running: 7, startsPerHour: "unlimited" }),
        answer(elsewhere, { type: "allow", running: "unlimited" }),
      ],
      { concurrency: "unbounded" },
    );
    expect(twice).toEqual(["answered", "already_answered"]);
    expect(yield* raised).toEqual({ running: 7 });
    expect((yield* ask(thread, { running: 7 }, () => Effect.die("no card"))).status).toBe(
      "already_allowed",
    );

    yield* openCard(thread, { startsPerHour: { current: 20, requested: 50 } });
    expect(yield* answer(thread, { type: "allow", startsPerHour: "unlimited" })).toBe("answered");
    expect(yield* raised).toEqual({ running: 7, startsPerHour: "unlimited" });
  }).pipe(Effect.provide(layerTest())),
);

it.effect("doesn't ask again after a no until the user writes", () =>
  Effect.gen(function* () {
    yield* setUp;
    yield* openCard(elsewhere, { running: { current: 4, requested: 12 } });
    expect(yield* answer(elsewhere, { type: "decline" })).toBe("answered");
    yield* TestClock.adjust("3 hours");
    // Another wish is the same question put differently, whoever has it.
    for (const asking of [thread, member, elsewhere]) {
      expect((yield* ask(asking, { startsPerHour: 21 }, () => Effect.die("no card"))).status).toBe(
        "declined",
      );
    }
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(
      messageUpdatedEvent(
        EventId.make("wrote"),
        makeMessage(thread.id, MessageId.make("wrote"), yield* DateTime.now, { role: "user" }),
      ),
    );
    expect((yield* ask(member, { running: 9 }, closed)).status).toBe("cancelled");
    expect(yield* raised).toEqual({});
  }).pipe(Effect.provide(layerTest())),
);

it.effect("takes a raise back when its card could not be answered", () => {
  let failing = false;
  let meanwhile: Effect.Effect<unknown> = Effect.void;
  return Effect.gen(function* () {
    yield* setUp;
    yield* openCard(thread, { running: { current: 4, requested: 12 } });
    expect(yield* answer(thread, { type: "allow", running: 6 })).toBe("answered");
    yield* openCard(
      thread,
      {
        running: { current: 6, requested: 12 },
        startsPerHour: { current: 20, requested: 50 },
      },
      2,
    );
    failing = true;
    expect(
      yield* answer(thread, { type: "allow", running: 9, startsPerHour: "unlimited" }, 2),
    ).toBe("record_failed");
    expect(yield* raised).toEqual({ running: 6 });

    // A limit the answer isn't about stays ended when the user ends it meanwhile.
    const raises = yield* VmTaskRaises.VmTaskRaises;
    yield* raises.update(VM, () => ({ running: 6, startsPerHour: "unlimited" }));
    yield* openCard(thread, { running: { current: 6, requested: 12 } }, 3);
    meanwhile = raises.update(VM, ({ startsPerHour: _, ...current }) => current).pipe(Effect.orDie);
    expect(yield* answer(thread, { type: "allow", running: 9 }, 3)).toBe("record_failed");
    expect(yield* raised).toEqual({ running: 6 });
  }).pipe(
    Effect.provide(
      layerTest(
        Effect.suspend(() =>
          failing
            ? Effect.andThen(
                meanwhile,
                Effect.fail(
                  new Orchestrator.OrchestratorCommandRejectedError({
                    commandId: "command" as never,
                    commandType: "vm_task_limit_request.record",
                    cause: new Error("orchestrator unavailable"),
                  }),
                ),
              )
            : Effect.void,
        ),
      ),
    ),
  );
});
