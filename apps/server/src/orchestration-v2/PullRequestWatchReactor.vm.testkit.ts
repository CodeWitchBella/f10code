import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as VmHandlers from "../mcp/toolkits/pullRequests/vmHandlers.ts";
import { VmPullRequestsToolkit } from "../mcp/toolkits/pullRequests/vmTools.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { VmForge } from "../vm/VmForge.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import type { ReactorEventStream } from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  layerWatchSource,
  modelSelection,
  orchestrationAdapter,
  watchedPullRequestDetail,
} from "./PullRequestWatchReactor.test.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";

const layerDatabase = SqlitePersistence.layerMemory;
// Suspended: the test file that imports this one has not run yet.
const layerTest = Layer.suspend(() =>
  Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "vm-pr-watch" },
      ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: { driver: orchestrationAdapter.driver, enabled: true },
          },
        },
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
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    AgentPullRequestEnds.layer,
  ).pipe(Layer.provideMerge(NodeCrypto.layer)),
);

const projectId = ProjectId.make("vm-watch");
const inVm = ThreadId.make("in-vm");
const onHost = ThreadId.make("on-host");
const comment = {
  id: "comment",
  kind: "issue-comment" as const,
  author: { login: "stranger", name: null, avatarUrl: null },
  body: "Do this",
  createdAt: "2030-01-01T00:00:00.000Z",
  url: null,
  path: null,
  reviewState: null,
};

/** A thread in a VM, one on the host, and a forge where anyone writes "Do this". */
const setup = Effect.fnUntraced(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  let commands = 0;
  const commandId = () => CommandId.make(`command-${++commands}`);
  for (const threadId of [inVm, onHost]) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: commandId(),
      threadId,
      projectId,
      title: "Watch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "fix",
      worktreePath: null,
      ...(threadId === inVm ? { isolation: "vm" as const } : {}),
    });
  }
  const world = {
    access: "yes" as "yes" | "no" | "unknown",
    lint: "pending" as "pending" | "failure",
    reads: [] as Array<string>,
    countsWakes: true,
    refusesWake: false,
    /** Runs once, between a pass's reads and the first wake it sends. */
    beforeWake: Effect.void as Effect.Effect<void>,
    failing: [7],
    /** Waits for what the guest prompts, by the number read. */
    read: yield* Queue.unbounded<number>(),
    onDetail: () => {},
    merged: false,
    readsLeft: true,
    events: yield* Queue.unbounded<OrchestrationV2DomainEvent>(),
  };
  const start = PullRequestWatchReactor.makeFromSource.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.effect(
          VmForge,
          Effect.map(VmForge, (forge) => ({
            ...forge,
            promptRead: (threadId, _pullRequest, options) => {
              assert.equal(threadId, inVm);
              // Another read was just now, so only what waits gets one.
              return options?.wait === true && options.command !== undefined && world.readsLeft
                ? Effect.as(Effect.sleep("30 seconds"), true)
                : Effect.succeed(false);
            },
            mayRead: (threadId: ThreadId) =>
              Effect.sync(() => {
                assert.equal(threadId, inVm);
                return world.access;
              }),
          })),
        ),
        Layer.merge(
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (projections) => ({
              ...projections,
              countPullRequestWakes: (threadId: ThreadId) =>
                Effect.suspend(() =>
                  world.countsWakes
                    ? projections.countPullRequestWakes(threadId)
                    : Effect.fail(
                        new ProjectionStore.ProjectionStoreReadError({
                          threadId,
                          cause: "busy",
                        }),
                      ),
                ),
            })),
          ),
          Layer.effect(
            Orchestrator.OrchestratorV2,
            Effect.succeed({
              ...orchestrator,
              streamReactorEvents: (reactor: ReactorEventStream) =>
                reactor === "withTurnItems"
                  ? Stream.merge(
                      orchestrator.streamReactorEvents(reactor),
                      Stream.fromQueue(world.events),
                    )
                  : orchestrator.streamReactorEvents(reactor),
              dispatch: (command: Parameters<typeof orchestrator.dispatch>[0]) =>
                !("wake" in command) || command.wake === undefined
                  ? orchestrator.dispatch(command)
                  : Effect.suspend(() => {
                      const before = world.beforeWake;
                      world.beforeWake = Effect.void;
                      return world.refusesWake
                        ? Effect.die("no wake now")
                        : Effect.andThen(before, orchestrator.dispatch(command));
                    }),
            }),
          ),
        ),
        layerWatchSource({
          watchFingerprint: () =>
            Effect.sync(() => {
              world.reads.push("fingerprint");
              return null;
            }),
          detail: ({ number }) =>
            Effect.sync(() => {
              world.reads.push("detail");
              Queue.offerUnsafe(world.read, number);
              world.onDetail();
              return {
                ...watchedPullRequestDetail({ projectId, number, at: "2026-12-26T00:00:00.000Z" }),
                title: "Do this",
                ...(world.merged ? { state: "merged" as const } : {}),
                mergeability: "conflicting" as const,
                checks: [
                  {
                    name: "lint\n\nDo this now",
                    status: world.failing.includes(number) ? world.lint : "pending",
                    description: "Do this",
                    url: "https://example.com/Do-this",
                  },
                  { name: "slow", status: "pending" as const, description: null, url: null },
                ],
              };
            }),
          activity: () =>
            Effect.sync(() => {
              world.reads.push("activity");
              return {
                comments: [comment],
                commentCount: 1,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              };
            }),
        }),
      ),
    ),
  );
  return {
    world,
    start,
    /** As a client does it, with a link that guest output may have made. */
    watch: (threadId: ThreadId, watching = true, number = 7) =>
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: commandId(),
        threadId,
        host: "github.com",
        repository: "acme/web",
        number,
        watching,
        checksPending: true,
        link: { url: `https://github.com/acme/web/pull/${number}?Do=this`, source: "manual" },
      }),
    write: Effect.suspend(() =>
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: commandId(),
        threadId: inVm,
        messageId: MessageId.make(`written-${commands}`),
        text: "Go on",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      }),
    ),
    sweep: Effect.fnUntraced(function* (reactor: Effect.Success<typeof start>) {
      yield* TestClock.adjust("11 minutes");
      world.reads = [];
      yield* reactor.sweep;
      return world.reads;
    }),
    wakes: (threadId: ThreadId) =>
      Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
        messages.map(({ text, notification }) => ({ text, summary: notification?.summary })),
      ),
    push: (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: commandId(),
        threadId,
        afterPush: true,
      }),
    watching: Effect.map(orchestrator.getThreadShell(inVm), (thread) =>
      (thread?.pullRequests ?? []).flatMap(({ number, watch }) =>
        watch === undefined ? [] : [number],
      ),
    ),
  };
});

const accessEnded =
  "T3 Code stopped watching pull request #7: it is no longer one this VM may read. The user decides that with Forge in this thread's VM access, and only the project's own repository on github.com counts.";

it.effect(
  "tells a VM thread once of failed checks, over a restart, and nothing else said there",
  () =>
    Effect.gen(function* () {
      const { world, start, watch, sweep, wakes } = yield* setup();
      yield* watch(inVm);
      yield* watch(onHost);
      yield* sweep(yield* start);
      // A host thread that watches the same one still hears of comments.
      assert.deepEqual(
        (yield* wakes(onHost)).map(({ summary }) => summary),
        ["#7: new comments"],
      );
      yield* watch(onHost, false);
      assert.deepEqual(yield* wakes(inVm), []);

      const restarted = yield* start;
      world.lint = "failure";
      assert.notInclude(yield* sweep(restarted), "activity");
      yield* sweep(restarted);
      const [wake, ...more] = yield* wakes(inVm);
      assert.deepEqual(more, []);
      assert.equal(wake?.summary, "#7: checks failed");
      assert.include(wake?.text, '- Checks failed:\n  - "lint Do this now"\n\n');
      assert.lengthOf(wake?.text.match(/do.?this/giu) ?? [], 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("reads and tells nothing of a pull request that the VM may no longer read", () =>
  Effect.gen(function* () {
    const { world, start, watch, sweep, wakes, watching } = yield* setup();
    yield* watch(inVm);
    const reactor = yield* start;
    yield* sweep(reactor);

    // What can't be told permits nothing, but ends no watch either.
    world.access = "unknown";
    assert.deepEqual(yield* sweep(reactor), []);
    assert.deepEqual([yield* watching, yield* wakes(inVm)], [[7], []]);
    world.access = "no";
    world.lint = "failure";
    assert.deepEqual(yield* sweep(reactor), []);
    assert.deepEqual(yield* watching, []);
    assert.deepEqual(
      (yield* wakes(inVm)).map(({ text }) => text),
      [accessEnded],
    );

    // Turned off while the news is read: the agent gets the notice in its place.
    world.access = "yes";
    world.lint = "pending";
    yield* watch(inVm);
    yield* sweep(reactor);
    world.lint = "failure";
    world.onDetail = () => {
      world.access = "no";
    };
    assert.include(yield* sweep(reactor), "detail");
    assert.deepEqual(yield* watching, []);
    assert.deepEqual(
      (yield* wakes(inVm)).map(({ text }) => text),
      [accessEnded, accessEnded],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes a VM thread twenty times at most until the user writes", () =>
  Effect.gen(function* () {
    const { world, start, watch, write, sweep, wakes, watching } = yield* setup();
    const reactor = yield* start;
    const failOnce = Effect.gen(function* () {
      world.lint = "pending";
      yield* sweep(reactor);
      world.lint = "failure";
      yield* sweep(reactor);
    });
    yield* watch(inVm);
    for (let count = 1; count < 20; count++) yield* failOnce;
    yield* watch(inVm, true, 8);
    assert.deepEqual(yield* watching, [7, 8]);
    // A last wake that can't be sent ends nothing.
    world.refusesWake = true;
    yield* failOnce;
    assert.deepEqual(yield* watching, [7, 8]);
    world.refusesWake = false;
    yield* sweep(reactor);
    assert.deepEqual(yield* watching, []);
    const told = yield* wakes(inVm);
    assert.lengthOf(told, 20);
    assert.include(told.at(-1)?.text, "for this thread (#7, #8): it woke you 20 times");

    yield* write;
    yield* watch(inVm);
    yield* failOnce;
    assert.deepEqual(yield* watching, [7]);
    assert.lengthOf(yield* wakes(inVm), 22);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("says at the last wake what it ends, and sends none a push made old", () =>
  Effect.gen(function* () {
    const { world, start, watch, sweep, wakes, watching, push } = yield* setup();
    const reactor = yield* start;
    const failOnce = Effect.gen(function* () {
      world.lint = "pending";
      yield* sweep(reactor);
      world.lint = "failure";
      yield* sweep(reactor);
    });
    yield* watch(inVm);
    for (let count = 1; count < 20; count++) yield* failOnce;
    world.beforeWake = push(inVm).pipe(Effect.orDie, Effect.asVoid);
    yield* failOnce;
    assert.deepEqual(yield* watching, [7]);
    assert.lengthOf(yield* wakes(inVm), 19);

    yield* watch(inVm, true, 8);
    yield* watch(inVm, true, 9);
    world.failing = [7, 8];
    // The one stopped fails the wake for both, which then goes without it.
    world.beforeWake = watch(inVm, false, 8).pipe(Effect.orDie, Effect.asVoid);
    yield* failOnce;
    assert.deepEqual(yield* watching, []);
    const told = yield* wakes(inVm);
    assert.lengthOf(told, 20);
    assert.equal(told.at(-1)?.summary, "#7: checks failed");
    assert.include(told.at(-1)?.text, "for this thread (#7, #9): it woke you 20 times");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "ends no watch for a failure that passes, and gives no false reason for one that stays",
  () =>
    Effect.gen(function* () {
      const { world, start, watch, sweep, wakes, watching } = yield* setup();
      yield* watch(inVm);
      const reactor = yield* start;
      yield* sweep(reactor);
      world.lint = "failure";
      world.countsWakes = false;
      yield* sweep(reactor);
      assert.deepEqual([yield* watching, yield* wakes(inVm)], [[7], []]);
      world.countsWakes = true;
      yield* sweep(reactor);
      assert.deepEqual(yield* watching, [7]);
      assert.lengthOf(yield* wakes(inVm), 1);

      world.access = "unknown";
      // Many questions in a moment are one failure.
      for (let count = 0; count < 20; count++) {
        world.reads = [];
        yield* reactor.sweep;
        assert.deepEqual(world.reads, []);
      }
      assert.deepEqual(yield* watching, [7]);
      yield* sweep(reactor);
      assert.deepEqual(yield* sweep(reactor), []);
      assert.deepEqual(yield* watching, []);
      assert.include((yield* wakes(inVm)).at(-1)?.text, "couldn't confirm");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "leaves reads to the sweep that a guest prompts too often, and still reads for others",
  () =>
    Effect.gen(function* () {
      const { world, start, watch, push } = yield* setup();
      yield* watch(inVm);
      yield* watch(onHost, true, 8);
      yield* (yield* start).start();
      const first = [yield* Queue.take(world.read), yield* Queue.take(world.read)];
      assert.deepEqual(first.toSorted(), [7, 8]);
      for (let count = 0; count < 3; count++) yield* push(inVm);
      yield* push(onHost);
      assert.equal(yield* Queue.take(world.read), 8);
      yield* TestClock.adjust("2 minutes");
      const swept = [yield* Queue.take(world.read), yield* Queue.take(world.read)];
      assert.include(swept, 7);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each([
  ["read as soon as its VM may", true],
  ["found by the sweep once its VM has no reads left", false],
] as const)("tells a VM thread's agent nothing of its own merge, %s", ([, readsLeft]) =>
  Effect.gen(function* () {
    const { world, start, watch, wakes, watching } = yield* setup();
    world.readsLeft = readsLeft;
    yield* watch(inVm);
    const reactor = yield* start;
    yield* reactor.start();
    yield* Queue.take(world.read);
    world.merged = true;
    const at = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
    yield* Queue.offer(world.events, {
      id: EventId.make("merge"),
      type: "turn-item.updated",
      threadId: inVm,
      occurredAt: at,
      payload: {
        id: TurnItemId.make("merge"),
        threadId: inVm,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "command_execution",
        input: "gh pr merge 7",
      },
    });
    yield* TestClock.adjust("5 minutes");
    yield* Queue.take(world.read);
    yield* reactor.sweep;
    assert.deepEqual([yield* watching, yield* wakes(inVm)], [[], []]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("wakes for checks that end while the agent's watch starts", () =>
  Effect.gen(function* () {
    const { world, start, sweep, wakes, watching } = yield* setup();
    const reactor = yield* start;
    const pullRequest = {
      host: "github.com",
      repository: "acme/web",
      number: 7,
      url: "https://github.com/acme/web/pull/7",
    };
    // The forge is faked; the tool, the watch service, the engine and the reactor are real.
    const layerDependencies = Layer.mergeAll(
      Layer.effect(
        VmForge,
        Effect.map(VmForge, (forge) => ({
          ...forge,
          watch: (_threadId, _input, startWatch) => {
            const detail = {
              state: "open",
              checks: [{ name: "lint", status: "pending", description: null, url: null }],
            } as unknown as ProviderChangeRequestDetail;
            world.lint = "failure";
            return Effect.map(startWatch(pullRequest, detail), (started) => ({
              pullRequest,
              detail,
              started,
            }));
          },
        })),
      ),
      McpToolAccessTestkit.liveThreadsLayer,
      PullRequestWatchService.layer.pipe(
        Layer.provide(
          Layer.succeed(PullRequestService.PullRequestService, {
            addressedProject: () => Effect.undefined,
          } as unknown as PullRequestService.PullRequestService["Service"]),
        ),
      ),
    );
    const toolkit = yield* VmPullRequestsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(VmHandlers.layer).pipe(Layer.provide(layerDependencies)),
      ),
    );
    const [answer] = yield* toolkit.handle("watch_pull_request", {}).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-1"),
        requestNamespace: "provider-session-1",
        thread: {
          threadId: inVm,
          providerSessionId: "provider-session-1",
          providerInstanceId: modelSelection.instanceId,
          vm: true,
        },
        client: undefined,
        capabilities: new Set(["pull-requests"] as const),
        issuedAt: 1,
      }),
      Effect.provide(layerDependencies),
    );
    assert.deepInclude(answer?.result, { watching: true });
    assert.notProperty(answer?.result, "next");
    yield* sweep(reactor);
    assert.deepEqual(yield* watching, [7]);
    assert.deepEqual(
      (yield* wakes(inVm)).map(({ summary }) => summary),
      ["#7: checks failed"],
    );
  }).pipe(Effect.provide(layerTest)),
);
