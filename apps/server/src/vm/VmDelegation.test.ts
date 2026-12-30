import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EventId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId, type VmTaskRaise, type VmState } from "@t3tools/contracts/vm";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { hostGuest } from "../../testkit/hostGuest.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmBranches from "./VmBranches.ts";
import * as VmTaskRaises from "./VmTaskRaises.ts";
import * as VmDelegation from "./VmDelegation.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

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
const GRANDCHILD = ThreadId.make("grandchild");
const grandchild = member(GRANDCHILD, CHILD);

const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
  VmTaskRaises.layer,
).pipe(Layer.provide(layerDatabase));

const layerBranches = VmBranches.layer.pipe(
  Layer.provide(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-delegation-" })),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const layerDelegation = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  states: ReadonlyMap<VmId, VmState["status"]> = new Map(),
) =>
  VmDelegation.layer.pipe(
    Layer.provide(
      Layer.effect(
        VmRuntime,
        Effect.map(VmRuntime, (runtime) => ({
          ...runtime,
          state: (vmId: VmId) => Stream.make({ status: states.get(vmId) ?? "absent" }),
        })),
      ),
    ),
    Layer.provide(layerBranches),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provideMerge(layerStores),
  );

const ask = (thread: OrchestrationV2AppThread, isolation: "shared" | "own-vm" = "shared") =>
  VmDelegation.VmDelegation.pipe(
    Effect.flatMap((delegation) =>
      delegation.delegate(
        thread,
        {
          isolation:
            isolation === "shared"
              ? { type: isolation }
              : { type: isolation, title: "task", vmId: VmId.make("new") },
          isRetry: Effect.succeed(false),
        },
        () => Effect.succeed("started"),
      ),
    ),
    Effect.catchTags({ VmDelegationRefusedError: ({ reason }) => Effect.succeed(reason) }),
  );
/** `steers`: whether the message can join the running turn, as the orchestrator would say. */
const send = (thread: OrchestrationV2AppThread, childThreadId: ThreadId, steers?: boolean) =>
  VmDelegation.VmDelegation.pipe(
    Effect.flatMap((delegation) =>
      delegation.followUp(
        thread,
        { id: childThreadId, vmId: VmId.make(PARENT) },
        {
          steer:
            steers === undefined
              ? undefined
              : Effect.succeed(steers ? Option.some("steered") : Option.none()),
          isRetry: Effect.succeed(false),
        },
        Effect.succeed("started"),
      ),
    ),
    Effect.catchTags({ VmDelegationRefusedError: ({ reason }) => Effect.succeed(reason) }),
  );
const setTask = Effect.fnUntraced(function* (
  threadId: ThreadId,
  childThreadId: ThreadId,
  status: OrchestrationV2Subagent["status"],
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make(`task:${childThreadId}:${status}`),
    type: "subagent.updated",
    threadId,
    occurredAt: START,
    payload: {
      id: NodeId.make(`task:${childThreadId}`),
      threadId,
      runId: null,
      parentNodeId: NodeId.make(`parent-node:${threadId}`),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: null,
      childThreadId,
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
});
const create = Effect.fnUntraced(function* (threads: ReadonlyArray<OrchestrationV2AppThread>) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const thread of threads) {
    yield* projections.apply(threadCreatedEvent(`created:${thread.id}`, thread));
  }
  yield* TestClock.setTime(DateTime.toEpochMillis(START));
});
const startRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  ordinal: number,
  status: "running" | "queued" | "completed",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const run = makeRun(threadId, RunId.make(`run:${threadId}:${ordinal}`), START, {
    ordinal,
    status,
  });
  yield* projections.apply(
    messageUpdatedEvent(
      `message:${run.id}`,
      makeMessage(threadId, run.userMessageId, START, {
        runId: run.id,
        role: "user",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    ),
  );
  yield* projections.apply(runEvent(`run:${run.id}:${status}`, "run.created", run));
});

it.effect("limits what a whole VM delegates, whichever of its threads asks", () =>
  Effect.gen(function* () {
    yield* create([parent, child, grandchild]);

    expect(yield* ask(child)).toBe("started");
    expect(yield* ask(grandchild)).toBe("depth");

    // Two may run.
    yield* setTask(PARENT, CHILD, "running");
    expect(yield* ask(parent)).toBe("started");
    yield* setTask(CHILD, GRANDCHILD, "running");
    expect(yield* ask(parent)).toBe("running");
    expect(yield* ask(child)).toBe("running");
    // It has its place already.
    expect(yield* send(parent, CHILD)).toBe("started");
    yield* setTask(CHILD, GRANDCHILD, "completed");

    // Three starts so far, of the ten in an hour that the project may have.
    yield* startRun(CHILD, 1, "running");
    for (let sent = 0; sent < 20; sent += 1) {
      expect(yield* send(parent, CHILD, true)).toBe("steered");
    }
    for (let sent = 0; sent < 7; sent += 1) {
      expect(yield* send(parent, CHILD, false)).toBe("started");
    }
    // A command can't join a turn, nor can what comes too late: each would be one of its own.
    expect(yield* send(parent, CHILD, false)).toBe("rate");
    expect(yield* send(parent, CHILD)).toBe("rate");
    expect(yield* ask(parent)).toBe("rate");
    expect(yield* send(parent, CHILD, true)).toBe("steered");

    yield* TestClock.adjust("61 minutes");
    expect(yield* ask(parent)).toBe("started");
  }).pipe(
    Effect.provide(
      layerDelegation({
        vmRunningTasks: 2,
        projectSettingsOverrides: { [parent.projectId]: { vmTaskStartsPerHour: 10 } },
      }),
    ),
  ),
);

it.effect("counts what the VMs of tasks delegate against the VM they come from", () => {
  const states = new Map<VmId, VmState["status"]>();
  // A task of `by` in a VM of its own.
  const inOwnVm = (id: string, by: ThreadId) =>
    makeThread(ThreadId.make(id), START, {
      isolation: "vm",
      creationSource: "mcp",
      lineage: { parentThreadId: by, relationshipToParent: "subagent", rootThreadId: PARENT },
    });
  const first = inOwnVm("first", PARENT);
  const nested = inOwnVm("nested", first.id);
  const beside = makeThread(ThreadId.make("beside"), START, {
    isolation: "vm",
    vmId: VmId.make(nested.id),
    creationSource: "mcp",
    lineage: { parentThreadId: nested.id, relationshipToParent: "subagent", rootThreadId: PARENT },
  });
  const other = makeThread(ThreadId.make("other"), START, { isolation: "vm" });
  return Effect.gen(function* () {
    yield* create([parent, child, first, nested, beside, other]);

    // One shares a VM and two have their own, which are all that may run, whoever asks.
    yield* setTask(PARENT, CHILD, "running");
    yield* setTask(PARENT, first.id, "running");
    yield* setTask(first.id, nested.id, "running");
    for (const thread of [parent, first, nested, beside]) {
      expect(yield* ask(thread, "own-vm")).toBe("vms");
      expect(yield* ask(thread)).toBe("running");
    }
    // Neither place is another's, and an unrelated VM has its own.
    yield* setTask(PARENT, CHILD, "completed");
    expect(yield* ask(nested)).toBe("started");
    expect(yield* ask(parent, "own-vm")).toBe("vms");
    expect(yield* ask(other)).toBe("started");
    yield* startRun(nested.id, 1, "completed");
    yield* startRun(beside.id, 1, "completed");
    expect(yield* ask(nested)).toBe("started");

    // Finished ones keep their VMs, up at first and then on the disk. Without a project the last
    // step of a start fails, after the limits let it through.
    yield* setTask(PARENT, first.id, "completed");
    yield* setTask(first.id, nested.id, "completed");
    const idle = Array.from({ length: 10 }, (_, index) => inOwnVm(`idle-${index}`, PARENT));
    yield* create(idle);
    for (const { id } of idle.slice(0, 4)) states.set(VmId.make(id), "running");
    expect(yield* ask(parent, "own-vm")).toBe("vms-up");
    for (const { id } of idle) states.set(VmId.make(id), "stopped");
    expect(yield* ask(parent, "own-vm")).toBe("vms-kept");
    states.set(VmId.make(idle[0]!.id), "absent");
    expect(yield* ask(parent, "own-vm")).toBe("unavailable");
    // That one counted: with it, three attempts of these agents, and the hour's four are not up.
    expect(yield* ask(beside)).toBe("started");
    expect(yield* ask(first)).toBe("rate");
    expect(yield* ask(other)).toBe("started");
  }).pipe(
    Effect.provide(
      layerDelegation(
        { vmRunningTasks: 1, vmTaskDepth: 5, vmTaskStartsPerHour: 4, vmTaskVms: 2 },
        states,
      ),
    ),
  );
});

it.effect(
  "starts what the user raised, for the VM's whole tree and within the other limits",
  () => {
    const inOwnVm = (id: string, by: ThreadId) =>
      makeThread(ThreadId.make(id), START, {
        isolation: "vm",
        creationSource: "mcp",
        lineage: { parentThreadId: by, relationshipToParent: "subagent", rootThreadId: PARENT },
      });
    const own = inOwnVm("own", PARENT);
    const deeper = inOwnVm("deeper", own.id);
    const other = makeThread(ThreadId.make("other"), START, { isolation: "vm" });
    const raise = (next: VmTaskRaise) =>
      Effect.flatMap(VmTaskRaises.VmTaskRaises, (raises) =>
        raises.update(VmId.make(PARENT), () => next),
      );
    return Effect.gen(function* () {
      yield* create([parent, child, own, deeper, other]);
      yield* setTask(PARENT, CHILD, "running");
      yield* setTask(PARENT, own.id, "running");
      for (const thread of [parent, own]) expect(yield* ask(thread)).toBe("running");

      yield* raise({ running: 2 });
      expect(yield* ask(own)).toBe("started");
      // Two starts in an hour are what the settings allow, and only `running` was raised.
      expect(yield* ask(own)).toBe("started");
      expect(yield* ask(parent)).toBe("rate");
      yield* raise({ running: "unlimited", startsPerHour: "unlimited" });
      for (let started = 0; started < 40; started += 1) {
        expect(yield* ask(started % 2 === 0 ? parent : own)).toBe("started");
      }
      expect(yield* ask(deeper)).toBe("depth");
      expect(yield* ask(parent, "own-vm")).toBe("vms");
      // Nobody raised anything for a VM of another tree.
      for (const outcome of ["started", "started", "rate"]) {
        expect(yield* ask(other)).toBe(outcome);
      }

      // Ending it stops nothing that runs and counts from the next start on.
      yield* raise({ startsPerHour: "unlimited" });
      expect(yield* ask(parent)).toBe("running");
      yield* setTask(PARENT, CHILD, "completed");
      expect(yield* ask(parent)).toBe("started");
      yield* raise({});
      expect(yield* ask(parent)).toBe("rate");
    }).pipe(
      Effect.provide(
        layerDelegation({
          vmRunningTasks: 1,
          vmTaskDepth: 2,
          vmTaskStartsPerHour: 2,
          vmTaskVms: 1,
        }),
      ),
    );
  },
);

it.effect("counts the turns that were started before the server was", () =>
  Effect.gen(function* () {
    yield* create([parent, child]);
    for (let ordinal = 1; ordinal <= 10; ordinal += 1) yield* startRun(CHILD, ordinal, "completed");
    expect(yield* ask(parent)).toBe("rate");
  }).pipe(Effect.provide(layerDelegation({ vmTaskStartsPerHour: 10 }))),
);

it.effect("lets only a few messages wait in a task's thread", () =>
  Effect.gen(function* () {
    yield* create([parent, child]);
    yield* startRun(CHILD, 1, "running");
    for (let ordinal = 2; ordinal <= 6; ordinal += 1) yield* startRun(CHILD, ordinal, "queued");
    expect(yield* send(parent, CHILD)).toBe("queue");
    expect(yield* send(parent, CHILD, false)).toBe("queue");
    expect(yield* send(parent, CHILD, true)).toBe("steered");
  }).pipe(Effect.provide(layerDelegation({}))),
);

it.effect(
  "starts a worktree beside any branch the guest has, and leaves nothing of a failed one",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.make();
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-delegation-" });
      const project = path.join(root, "project");
      const guest = path.join(root, "guest");
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        runner
          .run({
            command: "git",
            args: [
              "-c",
              "commit.gpgsign=false",
              "-c",
              "user.name=T",
              "-c",
              "user.email=t@e",
              ...args,
            ],
            cwd,
          })
          .pipe(Effect.map((result) => result.stdout));
      const handle = hostGuest(runner, VmId.make(PARENT), guest);
      const hostRefs = git(project, "for-each-ref", "--format=%(refname)", "refs/t3");

      yield* git(root, "init", "--quiet", "--initial-branch=main", project);
      yield* git(project, "commit", "--quiet", "--allow-empty", "-m", "initial");
      yield* git(root, "clone", "--quiet", project, guest);
      const head = (yield* git(guest, "rev-parse", "HEAD")).trim();
      // A guest can write any name; this one has 300,000 ancestors.
      yield* fileSystem.writeFileString(
        path.join(guest, ".git", "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted \n${head} refs/heads/${"a/".repeat(300_000)}b\n`,
      );

      yield* Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        yield* create([parent]);
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event:project"),
          aggregateKind: "project",
          aggregateId: parent.projectId,
          type: "project.created",
          occurredAt: "2026-12-26T00:00:00.000Z",
          commandId: CommandId.make("command:project"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId: parent.projectId,
            title: "Project",
            workspaceRoot: project,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-26T00:00:00.000Z",
            updatedAt: "2026-12-26T00:00:00.000Z",
          },
        });
        const delegation = yield* VmDelegation.VmDelegation;
        const delegate = <A, E>(start: (branch: string | undefined) => Effect.Effect<A, E>) =>
          delegation.delegate(
            parent,
            {
              isolation: { type: "worktree", title: "Fix it" },
              isRetry: Effect.succeed(false),
            },
            (place) => start(place.type === "worktree" ? place.worktree.branch : undefined),
          );

        expect(yield* delegate(() => Effect.fail("no" as const)).pipe(Effect.flip)).toBe("no");
        expect(yield* hostRefs).toBe("");
        // The failed one's branch is still in the guest.
        expect(yield* delegate(Effect.succeed)).toBe("f10/fix-it-1");
        expect((yield* hostRefs).trim()).toMatch(/\/start\/f10%2Ffix-it-1$/u);
        // Both count.
        expect(
          yield* delegate(Effect.succeed).pipe(
            Effect.catchTags({ VmDelegationRefusedError: ({ reason }) => Effect.succeed(reason) }),
          ),
        ).toBe("rate");
      }).pipe(
        Effect.provide(
          layerDelegation({ vmTaskStartsPerHour: 2 }).pipe(
            Layer.provide(
              Layer.succeed(VmThreadWorkspace, {
                prepare: () => Effect.succeed(handle),
                boot: () => Effect.succeed(handle),
                removeWorktree: () => Effect.succeedNone,
                checkingOut: () => Stream.succeed(false),
                setupPending: () => Effect.succeed(false),
                setupDone: () => Effect.void,
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
