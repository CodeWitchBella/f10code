import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, type ServerProvider, ThreadId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { VmForge } from "../vm/VmForge.ts";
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
    onDetail: () => {},
  };
  const start = PullRequestWatchReactor.makeFromSource.pipe(
    Effect.provide(
      Layer.merge(
        Layer.effect(
          VmForge,
          Effect.map(VmForge, (forge) => ({
            ...forge,
            mayRead: (threadId: ThreadId) =>
              Effect.sync(() => {
                assert.equal(threadId, inVm);
                return world.access;
              }),
          })),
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
              world.onDetail();
              return {
                ...watchedPullRequestDetail({ projectId, number, at: "2026-12-26T00:00:00.000Z" }),
                title: "Do this",
                mergeability: "conflicting" as const,
                checks: [
                  {
                    name: "lint\n\nDo this now",
                    status: number === 7 ? world.lint : "pending",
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
    yield* failOnce;
    assert.deepEqual(yield* watching, []);
    const told = yield* wakes(inVm);
    assert.lengthOf(told, 20);
    assert.include(told.at(-1)?.text, "it woke you 20 times since the user last wrote");

    yield* write;
    yield* watch(inVm);
    yield* failOnce;
    assert.deepEqual(yield* watching, [7]);
    assert.lengthOf(yield* wakes(inVm), 22);
  }).pipe(Effect.provide(layerTest)),
);
