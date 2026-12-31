/**
 * Keeps an agent in a VM to the records of its own thread. The ids of most records are made from
 * the agent's own ids for its threads, turns and items, and storing a record under an id that exists
 * replaces it. A guest that reported another thread's ids would take over that thread's records.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import {
  type ProviderAdapterEvent,
  ProviderAdapterEventStreamError,
  type ProviderAdapterSessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { outsideSubagents } from "./VmMembers.ts";

const ID_COLUMNS = {
  messages: "message_id",
  nodes: "node_id",
  plans: "plan_id",
  provider_threads: "provider_thread_id",
  provider_turns: "provider_turn_id",
  runtime_requests: "runtime_request_id",
  subagents: "subagent_id",
  turn_items: "turn_item_id",
};
type Table = keyof typeof ID_COLUMNS;

interface Named {
  readonly record?: readonly [table: Table, id: string];
  readonly threads: ReadonlyArray<ThreadId | null | undefined>;
}

/** What an event writes to or ends. Undefined for one whose ids are all the host's own. */
const namedIn = (event: ProviderAdapterEvent): Named | undefined => {
  switch (event.type) {
    case "app_thread.created":
      return { threads: [event.appThread.id, event.appThread.lineage.parentThreadId] };
    case "provider_thread.updated":
      return {
        record: ["provider_threads", event.providerThread.id],
        threads: [event.providerThread.appThreadId],
      };
    case "provider_turn.updated":
      return { record: ["provider_turns", event.providerTurn.id], threads: [event.threadId] };
    case "background_work.updated":
    case "turn.terminal":
      return { record: ["provider_turns", event.providerTurnId], threads: [] };
    case "background_work.lost":
      return {
        record: ["provider_threads", event.providerThreadId],
        threads: [event.threadId],
      };
    case "node.updated":
      return { record: ["nodes", event.node.id], threads: [event.node.threadId] };
    case "subagent.updated":
      return {
        record: ["subagents", event.subagent.id],
        threads: [event.subagent.threadId, event.subagent.childThreadId],
      };
    case "message.updated":
      return { record: ["messages", event.message.id], threads: [event.message.threadId] };
    case "turn_item.updated":
      return { record: ["turn_items", event.turnItem.id], threads: [event.turnItem.threadId] };
    case "command_output.delta":
      return { record: ["turn_items", event.itemId], threads: [event.threadId] };
    case "runtime_request.updated":
      return {
        record: ["runtime_requests", event.runtimeRequest.id],
        threads: [event.threadId],
      };
    case "plan.updated":
      return { record: ["plans", event.plan.id], threads: [event.plan.threadId] };
    case "provider_session.updated":
    case "prompt_suggestion.updated":
    case "steer.updated":
    case "thread_model_selection.updated":
      return undefined;
    default:
      // One that upstream adds has to be sorted into one of these.
      return event satisfies never;
  }
};

/** About a second and a half, for a database that is busy. */
const CHECK_RETRY = { times: 5, schedule: Schedule.exponential("50 millis") } as const;

/** What a session of a thread reports, without what names another thread's records. */
export const makeOwnRecordsOnly = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  return (
    threadId: ThreadId,
    runtime: Pick<ProviderAdapterSessionRuntime, "driver" | "providerSessionId" | "events">,
  ) => {
    const own = new Set<string>([threadId]);
    let dropped = 0;
    /** Nobody's too: a subagent's thread is stored by the event that first names it. */
    const isOwnThread = Effect.fnUntraced(function* (named: ThreadId) {
      if (own.has(named)) return true;
      const owner = yield* outsideSubagents(named).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      );
      if (owner === null) return true;
      if (owner.id !== threadId) return false;
      own.add(named);
      return true;
    });
    const isOwn = Effect.fnUntraced(function* ({ record, threads }: Named) {
      for (const named of threads) {
        if (named != null && !(yield* isOwnThread(named))) return false;
      }
      if (record === undefined) return true;
      const [table, id] = record;
      const key = `${table}:${id}`;
      if (own.has(key)) return true;
      const [stored] = yield* sql<{ readonly thread_id: ThreadId | null }>`
        SELECT thread_id FROM ${sql(`orchestration_v2_projection_${table}`)}
        WHERE ${sql(ID_COLUMNS[table])} = ${id}
      `;
      // Until it is stored, another session can still be the one that stores it.
      if (stored?.thread_id == null) return true;
      if (!(yield* isOwnThread(stored.thread_id))) return false;
      if (own.has(stored.thread_id)) own.add(key);
      return true;
    });
    return runtime.events.pipe(
      Stream.filterEffect((event) => {
        const named = namedIn(event);
        if (named === undefined) return Effect.succeed(true);
        return isOwn(named).pipe(
          Effect.retry(CHECK_RETRY),
          // Neither dropped nor passed on unchecked: the run ends, and says why.
          Effect.mapError(
            (cause) =>
              new ProviderAdapterEventStreamError({
                driver: runtime.driver,
                providerSessionId: runtime.providerSessionId,
                raisedByT3: true,
                cause,
              }),
          ),
          Effect.tap((allowed) => {
            if (allowed) return Effect.void;
            dropped += 1;
            // A guest can cause as many as it likes: after the first ones, only at each doubling.
            if (dropped > 20 && !Number.isInteger(Math.log2(dropped))) return Effect.void;
            return Effect.logWarning("vm.foreign-record", {
              threadId,
              type: event.type,
              ...named,
              dropped,
            });
          }),
        );
      }),
    );
  };
});

/** Any driver, with its sessions in VMs kept to their own records. */
export const withOwnRecords = <R>(
  driver: AnyProviderDriver<R>,
): AnyProviderDriver<R | SqlClient.SqlClient | Digest.Digest> => ({
  ...driver,
  create: Effect.fn("VmOwnRecords.createDriver")(function* (input) {
    const instance = yield* driver.create(input);
    const ownRecordsOnly = yield* makeOwnRecordsOnly.pipe(Effect.provide(ProjectionStore.layer));
    const adapter = instance.orchestrationAdapter;
    return {
      ...instance,
      orchestrationAdapter: {
        ...adapter,
        openSession: (session) =>
          session.runtimePolicy.isolation === "vm"
            ? Effect.map(adapter.openSession(session), (runtime) =>
                // Some of its properties are getters, which a spread would read only now.
                Object.defineProperties({} as ProviderAdapterSessionRuntime, {
                  ...Object.getOwnPropertyDescriptors(runtime),
                  events: { value: ownRecordsOnly(session.threadId, runtime), enumerable: true },
                }),
              )
            : adapter.openSession(session),
      },
    };
  }),
});
