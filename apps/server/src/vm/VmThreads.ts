/**
 * The threads the agents of a VM may read: those that work in it, those the user handed over to it,
 * and the VM threads of the projects on its Can read list. Any process in the guest can call the
 * tools as any of the VM's threads, so all of them read the same.
 */
import type { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { threadVmId, type VmId } from "@t3tools/contracts/vm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ServerSettings from "../serverSettings.ts";
import { accessNow } from "./VmAccess.ts";
import { VmGivenCredentials } from "./VmGivenCredentials.ts";
import { makeVmRootOf } from "./VmMembers.ts";

/** For a VM and those made for its tasks together. */
const WINDOW = Duration.hours(1);
const CALLS_PER_WINDOW = 600;

/**
 * What a VM sees of a timeline. The rest is the host's, the user's or the provider's business: which
 * credentials were asked for, where the thread moved, how its account fails.
 */
const READABLE_ITEMS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_message",
  "assistant_message",
  "proposed_plan",
  "todo_list",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "user_input_request",
]);

export class VmThreadsRefusedError extends Schema.TaggedError<VmThreadsRefusedError>()(
  "VmThreadsRefusedError",
  {
    reason: Schema.Literals(["not-readable", "calls", "unavailable"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      // One text for every case, so that asking doesn't reveal which threads there are.
      case "not-readable":
        return "Not readable here: there is no such thread, or the user hasn't let this VM read it. If the work needs it, tell the user, who can add it under Can read in this thread's VM access.";
      case "calls":
        return `Refused: this VM's agents and their tasks looked at threads ${CALLS_PER_WINDOW} times within the last hour, the most allowed. Go on without them.`;
      case "unavailable":
        return "T3 Code couldn't read threads. Try again.";
    }
  }
}

export interface VmReadThread {
  readonly shell: OrchestrationV2ThreadShell;
  readonly projectTitle: string;
  readonly handedOver: boolean;
  readonly archived: boolean;
}

export class VmThreads extends Context.Reference<{
  /** The readable threads from `offset`, last updated first. */
  readonly list: (
    threadId: ThreadId,
    input: { readonly offset: number; readonly limit: number },
  ) => Effect.Effect<
    { readonly threads: ReadonlyArray<VmReadThread>; readonly hasMore: boolean },
    VmThreadsRefusedError
  >;
  readonly search: (
    threadId: ThreadId,
    input: { readonly query: string; readonly limit: number },
  ) => Effect.Effect<
    {
      readonly matches: ReadonlyArray<ThreadSearch.ThreadSearchHit>;
      readonly incomplete: boolean;
    },
    VmThreadsRefusedError
  >;
  readonly read: (
    threadId: ThreadId,
    target: ThreadId,
    options: {
      readonly view: "messages" | "activity";
      readonly limit: number;
      readonly itemId?: TurnItemId | undefined;
      readonly afterPosition?: number | undefined;
      readonly beforePosition?: number | undefined;
    },
  ) => Effect.Effect<
    {
      readonly thread: VmReadThread;
      readonly timeline: ProjectionStore.ProjectionTimelinePage;
      /** The positions the page spans, with those of items a VM doesn't see. */
      readonly span: { readonly first: number; readonly last: number } | null;
      readonly messagesByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ConversationMessage>
      >;
    },
    VmThreadsRefusedError
  >;
}>("t3/vm/VmThreads", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const refuse = () => Effect.fail(new VmThreadsRefusedError({ reason: "unavailable" }));
    return { list: refuse, search: refuse, read: refuse };
  },
}) {}

const unavailable = (cause: unknown) => new VmThreadsRefusedError({ reason: "unavailable", cause });

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const settings = yield* ServerSettings.ServerSettingsService;
  const given = yield* VmGivenCredentials;
  const rootOf = yield* makeVmRootOf;
  // One for all VMs, so that they never hold every place that history reads have.
  const oneAtATime = yield* Semaphore.make(1);

  // By the first VM of a tree. Counted before the work, so a call that is refused counts too.
  const uses = new Map<VmId, { calls: ReadonlyArray<number>; gate: Semaphore.Semaphore }>();
  const usesOf = (root: VmId) => {
    const known = uses.get(root);
    if (known !== undefined) return known;
    const fresh = { calls: [], gate: Semaphore.makeUnsafe(1) };
    uses.set(root, fresh);
    return fresh;
  };

  const callingVm = Effect.fn("VmThreads.callingVm")(function* (threadId: ThreadId) {
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unavailable));
    if (thread === null || thread.deletedAt !== null || thread.isolation !== "vm") {
      return yield* unavailable("The thread is gone, or in no VM.");
    }
    return threadVmId(thread);
  });

  /** What the VM may read now, last updated first. */
  const readableNow = Effect.fn("VmThreads.readableNow")(
    function* (threadId: ThreadId) {
      const vmId = yield* callingVm(threadId);
      const access = yield* accessNow(threadId);
      const handedOver = access?.handedOver ?? new Set<ThreadId>();
      const threads = yield* projections.listVmReadableThreads({
        vmId,
        handedOver,
        projects: access?.readableProjects ?? new Set(),
      });
      return { handedOver, threads: new Map(threads.map((thread) => [thread.id, thread])) };
    },
    Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
    Effect.provideService(VmGivenCredentials, given),
    Effect.mapError(unavailable),
  );
  type Readable = Effect.Success<ReturnType<typeof readableNow>>;

  /** Runs a call within the VM's limits, on what it may read once its turn has come. */
  const call = Effect.fn("VmThreads.call")(function* <A>(
    threadId: ThreadId,
    use: (readable: Readable) => Effect.Effect<A, VmThreadsRefusedError>,
  ) {
    const root = yield* rootOf(yield* callingVm(threadId)).pipe(Effect.mapError(unavailable));
    const now = yield* Clock.currentTimeMillis;
    const used = usesOf(root);
    const recent = used.calls.filter((at) => at > now - Duration.toMillis(WINDOW));
    if (recent.length >= CALLS_PER_WINDOW) {
      return yield* new VmThreadsRefusedError({ reason: "calls" });
    }
    used.calls = [...recent, now];
    return yield* readableNow(threadId).pipe(
      Effect.flatMap(use),
      McpToolAccess.inHistoryRead,
      oneAtATime.withPermit,
      used.gate.withPermit,
    );
  });

  const describe = Effect.fn("VmThreads.describe")(function* (
    readable: Readable,
    ids: ReadonlyArray<ThreadId>,
  ) {
    if (ids.length === 0) return [];
    const snapshot = yield* projections.getShellSnapshot({ threadIds: ids });
    const shells = new Map(
      [...snapshot.threads, ...snapshot.archivedThreads].map((shell) => [shell.id, shell]),
    );
    return yield* Effect.forEach(ids, (id) =>
      Effect.gen(function* () {
        const shell = shells.get(id);
        const thread = readable.threads.get(id);
        if (shell === undefined || thread === undefined) return [];
        const project = yield* projects.get(shell.projectId);
        return [
          {
            shell,
            projectTitle: Option.match(project, { onNone: () => "", onSome: ({ title }) => title }),
            handedOver: readable.handedOver.has(id),
            archived: thread.archived,
          } satisfies VmReadThread,
        ];
      }),
    ).pipe(Effect.map((rows) => rows.flat()));
  }, Effect.mapError(unavailable));

  return {
    list: Effect.fn("VmThreads.list")(function (threadId, { offset, limit }) {
      return call(threadId, (readable) => {
        const listed = [...readable.threads.values()].filter(
          (thread) =>
            !thread.nativeSubagent && (!thread.archived || readable.handedOver.has(thread.id)),
        );
        return describe(
          readable,
          listed.slice(offset, offset + limit).map(({ id }) => id),
        ).pipe(Effect.map((threads) => ({ threads, hasMore: listed.length > offset + limit })));
      });
    }),
    search: Effect.fn("VmThreads.search")(function (threadId, input) {
      return call(threadId, (readable) =>
        threadSearch
          .searchThreads({ ...input, threadIds: [...readable.threads.keys()] })
          .pipe(Effect.mapError(unavailable)),
      );
    }),
    read: Effect.fn("VmThreads.read")(function (threadId, target, { view, limit, ...at }) {
      return call(
        threadId,
        Effect.fnUntraced(function* (readable) {
          if (!readable.threads.has(target)) {
            return yield* new VmThreadsRefusedError({ reason: "not-readable" });
          }
          const [thread] = yield* describe(readable, [target]);
          if (thread === undefined) {
            return yield* new VmThreadsRefusedError({ reason: "not-readable" });
          }
          const page = yield* projections
            .getTimelinePage(target, {
              view,
              limit,
              inheritedFrom: new Set(readable.threads.keys()),
              ...(at.itemId === undefined ? {} : { itemId: at.itemId }),
              ...(at.afterPosition === undefined ? {} : { afterPosition: at.afterPosition }),
              ...(at.beforePosition === undefined && at.afterPosition !== undefined
                ? {}
                : { beforePosition: at.beforePosition ?? Number.POSITIVE_INFINITY }),
            })
            .pipe(Effect.mapError(unavailable));
          const items = page.items.filter(({ item }) => READABLE_ITEMS.has(item.type));
          const messageIds = new Map<ThreadId, Array<MessageId>>();
          for (const { item, sourceThreadId } of items) {
            if (item.type !== "user_message") continue;
            messageIds.set(sourceThreadId, [
              ...(messageIds.get(sourceThreadId) ?? []),
              item.messageId,
            ]);
          }
          const messages = yield* Effect.forEach(messageIds, ([source, ids]) =>
            projections.getThreadRecords(source, ["messages"], { messageIds: ids }).pipe(
              Effect.map((records) => [source, records.messages] as const),
              Effect.mapError(unavailable),
            ),
          );
          const [first, last] = [page.items[0]?.position, page.items.at(-1)?.position];
          // An item it doesn't see is answered like one that isn't there.
          const missing = at.itemId !== undefined && items.length === 0;
          return {
            thread,
            timeline: { ...page, items, ...(missing ? { hasMore: false, hasEarlier: false } : {}) },
            span: missing || first === undefined || last === undefined ? null : { first, last },
            messagesByThreadId: new Map(messages),
          };
        }),
      );
    }),
  } satisfies Context.Service.Shape<typeof VmThreads>;
});

export const layer = Layer.effect(VmThreads, make);
