import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { makeOwnRecordsOnly } from "./VmOwnRecords.ts";

const own = ThreadId.make("thread-own");
const subagent = ThreadId.make("thread-own-subagent");
const foreign = ThreadId.make("thread-foreign");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

const storeThread = Effect.fnUntraced(function* (id: ThreadId, parentThreadId: ThreadId | null) {
  const now = yield* DateTime.now;
  yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
    id: EventId.make(`event-${id}`),
    threadId: id,
    occurredAt: now,
    type: "thread.created",
    payload: {
      createdBy: parentThreadId === null ? "user" : "agent",
      creationSource: parentThreadId === null ? "web" : "provider",
      id,
      projectId: ProjectId.make("project"),
      title: "Thread",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-6-luna" },
      runtimeMode: "full-access",
      interactionMode: "default",
      activeProviderThreadId: null,
      branch: null,
      worktreePath: null,
      isolation: "vm",
      lineage: {
        parentThreadId,
        relationshipToParent: parentThreadId === null ? null : "subagent",
        rootThreadId: parentThreadId ?? id,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
});

const storeTurn = Effect.fnUntraced(function* (id: string, threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, provider_thread_id, node_id, thread_id, ordinal, status, payload_json)
    VALUES (${id}, ${`provider-thread-${id}`}, 'node', ${threadId}, 1, 'running', '{}')
  `;
});

const terminal = (turn: string): ProviderAdapterEvent => ({
  type: "turn.terminal",
  driver,
  providerThreadId: ProviderThreadId.make("provider-thread"),
  providerTurnId: ProviderTurnId.make(turn),
  runOrdinal: 1,
  status: "completed",
  failure: null,
  threadDisposition: "reusable",
});
const output = (threadId: ThreadId): ProviderAdapterEvent =>
  ({ type: "command_output.delta", driver, threadId, itemId: "item", chunk: "" }) as never;

/** What a session of `own` lets through of the events given to it. */
const session = Effect.gen(function* () {
  const events = yield* Queue.unbounded<ProviderAdapterEvent>();
  const ownRecordsOnly = yield* makeOwnRecordsOnly;
  const passed = yield* Queue.unbounded<string>();
  const running = yield* ownRecordsOnly(own, {
    driver,
    providerSessionId: ProviderSessionId.make("session"),
    events: Stream.fromQueue(events),
  }).pipe(
    Stream.runForEach((event) =>
      Queue.offer(passed, "providerTurnId" in event ? event.providerTurnId! : event.type),
    ),
    Effect.forkScoped,
  );
  return { events, passed, running };
});

it.effect("lets a session write only to its own thread's records and its subagents'", () =>
  Effect.gen(function* () {
    yield* storeThread(own, null);
    yield* storeThread(subagent, own);
    yield* storeThread(foreign, null);
    yield* storeTurn("own", own);
    yield* storeTurn("subagent", subagent);
    yield* storeTurn("foreign", foreign);
    const { events, passed } = yield* session;

    yield* Queue.offerAll(events, [
      terminal("foreign"),
      terminal("own"),
      output(foreign),
      output(subagent),
      terminal("subagent"),
      terminal("new"),
    ]);
    assert.deepEqual(yield* Queue.takeN(passed, 4), [
      "own",
      "command_output.delta",
      "subagent",
      "new",
    ]);

    // Naming an id first doesn't make it the session's.
    yield* storeTurn("new", foreign);
    yield* Queue.offerAll(events, [terminal("new"), terminal("own")]);
    assert.equal(yield* Queue.take(passed), "own");
  }).pipe(Effect.scoped, Effect.provide(makePersistenceLayers().layerAll)),
);

it.effect("a check that fails is made again, then ends the session's events with its cause", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* storeThread(own, null);
    yield* storeTurn("own", own);
    const table = "orchestration_v2_projection_provider_turns";
    const hide = sql.unsafe(`ALTER TABLE ${table} RENAME TO hidden`);
    const { events, passed, running } = yield* session;

    yield* hide;
    yield* Queue.offer(events, terminal("own"));
    yield* TestClock.adjust("200 millis");
    yield* sql.unsafe(`ALTER TABLE hidden RENAME TO ${table}`);
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Queue.take(passed), "own");

    yield* hide;
    yield* Queue.offer(events, terminal("other"));
    yield* TestClock.adjust("2 seconds");
    const error = yield* Effect.flip(Fiber.join(running));
    assert.equal(error._tag, "ProviderAdapterEventStreamError");
    assert.equal((error.cause as { readonly _tag?: string })._tag, "SqlError");
    assert.equal(yield* Queue.size(passed), 0);
  }).pipe(Effect.scoped, Effect.provide(makePersistenceLayers().layerAll)),
);
