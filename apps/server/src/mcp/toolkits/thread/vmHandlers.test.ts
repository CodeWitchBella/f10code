import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type VmAccessOverrides, VmId } from "@t3tools/contracts/vm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VmGivenCredentials from "../../../vm/VmGivenCredentials.ts";
import * as VmThreads from "../../../vm/VmThreads.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as VmHandlers from "./vmHandlers.ts";
import { VmThreadsToolkit } from "./vmTools.ts";

const START = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const own = ProjectId.make("project-own");
const other = ProjectId.make("project-other");
const gone = ProjectId.make("project-gone");

const runOf = (threadId: ThreadId) => RunId.make(`run:${threadId}`);
const inVm = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(ThreadId.make(id), START, { projectId: own, isolation: "vm", ...overrides });

const reader = inVm("reader");
const member = inVm("member", { vmId: VmId.make("reader"), creationSource: "mcp" });
const sameProject = inVm("same-project");
const foreign = inVm("foreign", { projectId: other, title: "Foreign needle" });
const archived = inVm("archived", { projectId: other, archivedAt: START });
const host = makeThread(ThreadId.make("host"), START, { projectId: other, title: "Host needle" });
const deleted = inVm("deleted", { projectId: other, deletedAt: START });
const inGoneProject = inVm("in-gone-project", { projectId: gone });
const fork = (source: OrchestrationV2AppThread) =>
  inVm(`fork-of-${source.id}`, {
    projectId: own,
    vmId: VmId.make("reader"),
    lineage: {
      parentThreadId: source.id,
      relationshipToParent: "fork",
      rootThreadId: source.id,
    },
    forkedFrom: { type: "run", threadId: source.id, runId: runOf(source.id) },
  });
const threads = [
  reader,
  member,
  sameProject,
  foreign,
  archived,
  host,
  deleted,
  inGoneProject,
  fork(foreign),
];

const setup = Effect.fnUntraced(function* () {
  // Before the layers, whose timers would each run through the years.
  yield* TestClock.setTime(DateTime.toEpochMillis(START));
  const context = yield* Layer.build(
    VmThreads.layer.pipe(
      Layer.provide(ThreadSearch.layer),
      Layer.provideMerge(VmGivenCredentials.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-threads-" })),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(
        Layer.mergeAll(
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ProjectStore.layer,
        ),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(context));
  const projections = yield* run(ProjectionStore.ProjectionStoreV2);
  const projects = yield* run(ProjectStore.ProjectStoreV2);
  for (const [sequence, projectId] of [own, other, gone].entries()) {
    const event = {
      sequence,
      aggregateKind: "project",
      aggregateId: projectId,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(START),
    } as const;
    yield* projects.apply({
      ...event,
      eventId: EventId.make(`created:${projectId}`),
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/home/user/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(START),
        updatedAt: DateTime.formatIso(START),
      },
    });
    if (projectId === gone) {
      yield* projects.apply({
        ...event,
        sequence: 10,
        eventId: EventId.make(`deleted:${projectId}`),
        type: "project.deleted",
        payload: { projectId, deletedAt: DateTime.formatIso(START) },
      });
    }
  }
  const addItem = (item: OrchestrationV2TurnItem) =>
    projections.apply(turnItemUpdatedEvent(`item:${item.id}`, item));
  for (const thread of threads) {
    const runId = runOf(thread.id);
    const messageId = MessageId.make(`message:${thread.id}`);
    const text = `needle of ${thread.id}`;
    yield* projections.apply(threadCreatedEvent(`created:${thread.id}`, thread));
    yield* projections.apply(
      runEvent(`run:${thread.id}`, "run.created", makeRun(thread.id, runId, START)),
    );
    yield* projections.apply(
      messageUpdatedEvent(
        `message:${thread.id}`,
        makeMessage(thread.id, messageId, START, { runId, role: "user", text }),
      ),
    );
    const {
      toolName: _toolName,
      input: _input,
      output: _output,
      ...item
    } = makeDynamicToolItem(thread.id, TurnItemId.make(`item:${thread.id}`), START, { runId });
    yield* addItem({
      ...item,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId,
      inputIntent: "turn_start",
      text,
      attachments: [],
    });
  }
  const {
    toolName: _toolName,
    input: _input,
    output: _output,
    ...secret
  } = makeDynamicToolItem(member.id, TurnItemId.make("item:secret"), START, {
    runId: runOf(member.id),
    ordinal: 2,
  });
  yield* addItem({
    ...secret,
    type: "secret_request",
    label: "GitHub token",
    reason: "To push",
    secretStatus: "saved",
  });

  const toolkit = yield* VmThreadsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(VmHandlers.layer).pipe(
        Layer.provide(Layer.succeedContext(context)),
      ),
    ),
  );
  const call = <Name extends keyof typeof VmThreadsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    threadId = reader.id,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof VmThreadsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-1"),
        requestNamespace: "provider-session-1",
        thread: {
          threadId,
          providerSessionId: "provider-session-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          vm: true,
        },
        client: undefined,
        capabilities: new Set([] as const),
        issuedAt: 1,
      }),
      Effect.provide(context),
    );
  let changes = 0;
  return {
    call,
    read: (threadId: ThreadId) =>
      call("t3_thread_read", { threadId, view: "activity" }).pipe(
        Effect.map(({ items }) => items.map(({ itemId }) => String(itemId))),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    listed: call("t3_thread_list", {}).pipe(
      Effect.map((page) => page.threads.map(({ threadId }) => String(threadId)).toSorted()),
    ),
    found: call("t3_thread_search", { query: "needle", limit: 20 }).pipe(
      Effect.map(({ matches }) => matches.map(({ threadId }) => String(threadId)).toSorted()),
    ),
    say: (thread: OrchestrationV2AppThread, text: string) =>
      projections.apply(
        messageUpdatedEvent(
          `said:${thread.id}`,
          makeMessage(thread.id, MessageId.make(`said:${thread.id}`), START, {
            role: "user",
            text,
          }),
        ),
      ),
    /** A message in the reader's thread, as a composer sends one that mentions a thread. */
    mention: (thread: OrchestrationV2AppThread, createdBy: "user" | "agent") =>
      projections.apply(
        messageUpdatedEvent(
          `mention:${thread.id}:${createdBy}`,
          makeMessage(reader.id, MessageId.make(`mention:${thread.id}:${createdBy}`), START, {
            role: "user",
            createdBy,
            text: `Read [${thread.title}](t3-context:thread-1), ${thread.id}`,
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  kind: "thread",
                  contextId: ComposerContextId.make("thread-1"),
                  label: thread.title,
                  environmentId: EnvironmentId.make("environment-1"),
                  threadId: thread.id,
                  title: thread.title,
                },
              ],
            },
          }),
        ),
      ),
    setAccess: (vmAccess: VmAccessOverrides) =>
      projections.apply({
        id: EventId.make(`access:${(changes += 1)}`),
        type: "thread.vm-access-updated",
        threadId: reader.id,
        occurredAt: START,
        payload: { ...reader, vmAccess },
      }),
  };
});

const ITEM = (thread: OrchestrationV2AppThread) => `item:${thread.id}`;

it.effect("reads a VM's own threads and what the user lets it read, and nothing else", () =>
  Effect.gen(function* () {
    const { call, read, listed, found, setAccess } = yield* setup();
    const refused = yield* read(ThreadId.make("no-such-thread"));
    expect(refused).toContain("Not readable here");

    // Its own, whichever project they are in, and no other thread of its project.
    const ofItsVm = ["fork-of-foreign", "member", "reader"];
    expect(yield* listed).toEqual(ofItsVm);
    expect(yield* found).toEqual(ofItsVm);
    for (const thread of [sameProject, foreign, archived, host, deleted, inGoneProject]) {
      expect(yield* read(thread.id)).toBe(refused);
    }

    yield* setAccess({ handedOver: { [foreign.id]: true } });
    expect(yield* read(foreign.id)).toEqual([ITEM(foreign)]);
    expect(yield* listed).toEqual(["foreign", ...ofItsVm]);
    expect(yield* found).toEqual(["foreign", ...ofItsVm]);
    expect(yield* read(archived.id)).toBe(refused);
    // Any thread of the VM reads the same.
    expect((yield* call("t3_thread_list", {}, member.id)).threads).toHaveLength(4);

    // Taken back.
    yield* setAccess({});
    expect(yield* read(foreign.id)).toBe(refused);
    expect(yield* listed).toEqual(ofItsVm);
    expect(yield* found).toEqual(ofItsVm);

    yield* setAccess({ readableProjects: { [other]: true, [gone]: true } });
    expect(yield* read(foreign.id)).toEqual([ITEM(foreign)]);
    expect(yield* read(archived.id)).toEqual([ITEM(archived)]);
    expect(yield* listed).toEqual(["foreign", ...ofItsVm]);
    expect(yield* found).toEqual(["foreign", ...ofItsVm]);
    for (const thread of [host, deleted, inGoneProject, sameProject]) {
      expect(yield* read(thread.id)).toBe(refused);
    }

    // A record that names one anyway, which `requireKnown` refuses to write.
    yield* setAccess({
      handedOver: { [host.id]: true, [deleted.id]: true, [inGoneProject.id]: true },
    });
    for (const thread of [host, deleted, inGoneProject]) {
      expect(yield* read(thread.id)).toBe(refused);
    }
  }).pipe(Effect.scoped),
);

it.effect("a mention or a link in a message lets nothing be read", () =>
  Effect.gen(function* () {
    const { read, listed, mention } = yield* setup();
    const refused = yield* read(ThreadId.make("no-such-thread"));
    const before = yield* listed;
    yield* mention(foreign, "user");
    yield* mention(foreign, "agent");
    expect(yield* read(foreign.id)).toBe(refused);
    expect(yield* listed).toEqual(before);
  }).pipe(Effect.scoped),
);

it.effect("leaves out what a thread took over from one that the VM can't read", () =>
  Effect.gen(function* () {
    const { call, setAccess } = yield* setup();
    const forked = fork(foreign);
    const page = () => call("t3_thread_read", { threadId: forked.id, view: "activity" });

    const partly = yield* page();
    expect(partly.items.map(({ itemId, position }) => [itemId, position])).toEqual([
      [ITEM(forked), 0],
    ]);
    const item = yield* call("t3_thread_read", {
      threadId: forked.id,
      itemId: TurnItemId.make(ITEM(foreign)),
    });
    const missing = yield* call("t3_thread_read", {
      threadId: forked.id,
      itemId: TurnItemId.make("item:no-such-item"),
    });
    expect(item).toEqual(missing);

    yield* setAccess({ handedOver: { [foreign.id]: true } });
    const whole = yield* page();
    expect(whole.items.map(({ itemId }) => itemId)).toEqual([ITEM(foreign), ITEM(forked)]);
  }).pipe(Effect.scoped),
);

it.effect("skips a message too long to search, and says so", () =>
  Effect.gen(function* () {
    const { call, say } = yield* setup();
    const search = call("t3_thread_search", { query: "haystack" });
    yield* say(member, "a haystack");
    const all = yield* search;
    expect(all.matches.map(({ threadId }) => threadId)).toEqual([member.id]);
    expect(all.note).toBeUndefined();

    yield* say(reader, `haystack ${"x".repeat(ThreadSearch.SCOPED_SEARCH_LIMITS.messageBytes)}`);
    const some = yield* search;
    expect(some.matches).toEqual(all.matches);
    expect(some.note).toContain("incomplete");
  }).pipe(Effect.scoped),
);

it.effect("answers with nothing of the host, and doesn't say what it withholds", () =>
  Effect.gen(function* () {
    const { call } = yield* setup();
    const answers = [
      yield* call("t3_thread_list", {}),
      yield* call("t3_thread_search", { query: "needle" }),
      yield* call("t3_thread_read", { threadId: member.id, view: "activity" }),
    ];
    const text = JSON.stringify(answers);
    for (const kept of ["/home/user", "GitHub token", "environment-1", "codex", "gpt-5.4"]) {
      expect(text).not.toContain(kept);
    }
    expect(
      yield* call("t3_thread_read", {
        threadId: member.id,
        itemId: TurnItemId.make("item:secret"),
      }),
    ).toEqual(
      yield* call("t3_thread_read", {
        threadId: member.id,
        itemId: TurnItemId.make("item:no-such-item"),
      }),
    );
  }).pipe(Effect.scoped),
);

it.effect("limits how often a VM's agents look at threads", () =>
  Effect.gen(function* () {
    const { call, read } = yield* setup();
    for (let count = 0; count < 600; count += 1) {
      yield* call("t3_thread_read", { threadId: reader.id, limit: 1 }, member.id);
    }
    expect(yield* read(reader.id)).toContain("the most allowed");
    yield* TestClock.adjust("61 minutes");
    expect(yield* read(reader.id)).toEqual([ITEM(reader)]);
  }).pipe(Effect.scoped),
);
