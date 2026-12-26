import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { type VmReadThread, VmThreads } from "../../../vm/VmThreads.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  THREAD_READ_TRUNCATED_NOTE,
  threadStatus,
  timelineItemsWithinBudget,
} from "../../OrchestratorMcpService.ts";
import { VmThreadsToolkit } from "./vmTools.ts";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_READ_LIMIT = 10;
const DEFAULT_ITEM_MAX_CHARS = 500;
/** Titles have no limit of their own, and each result has one. */
const NAME_MAX_LENGTH = 200;

const LEFT_OUT_NOTE =
  "This thread continues another one that you can't read. The items it took over from there are left out.";

const cut = (name: string) => name.slice(0, NAME_MAX_LENGTH);

// Field by field, so that what a thread gains later stays out until someone decides on it.
const describe = ({ shell, projectTitle, handedOver, archived }: VmReadThread) => ({
  threadId: shell.id,
  title: cut(shell.title),
  project: cut(projectTitle),
  status: threadStatus(shell),
  branch: shell.branch === null ? null : cut(shell.branch),
  ...(handedOver ? { handedOver: true as const } : {}),
  ...(archived ? { archived: true as const } : {}),
  updatedAt: DateTime.formatIso(shell.updatedAt),
});

const make = Effect.gen(function* () {
  const threads = yield* VmThreads;

  const callingThread = McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
    Effect.map(({ thread }) => thread.threadId),
  );

  return {
    t3_thread_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const currentThreadId = yield* callingThread;
        const offset = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_LIST_LIMIT;
        const page = yield* threads.list(currentThreadId, { offset, limit });
        return {
          currentThreadId,
          threads: page.threads.map(describe),
          nextCursor: page.hasMore ? offset + limit : null,
        };
      }),
    ),

    t3_thread_search: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const matches = yield* threads.search(yield* callingThread, {
          query: input.query,
          limit: input.limit ?? DEFAULT_SEARCH_LIMIT,
        });
        return {
          matches: matches.map(({ threadId, title, source, snippet, messageCreatedAt }) => ({
            threadId,
            title: cut(title),
            source,
            ...(snippet === undefined ? {} : { snippet }),
            ...(messageCreatedAt === undefined ? {} : { messageCreatedAt }),
          })),
        };
      }),
    ),

    t3_thread_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
        const { thread, timeline, span, messagesByThreadId } = yield* threads.read(
          yield* callingThread,
          input.threadId,
          {
            view: input.view ?? "messages",
            limit: input.limit ?? DEFAULT_READ_LIMIT,
            itemId: input.itemId,
            afterPosition: input.afterPosition,
            beforePosition: input.beforePosition,
          },
        );
        const described = describe(thread);
        const { items, start } = timelineItemsWithinBudget(
          { thread: described, note: `${THREAD_READ_TRUNCATED_NOTE} ${LEFT_OUT_NOTE}` },
          timeline.items.map((row) => ({
            row:
              // The files a person answered with are on the host.
              row.item.type === "user_input_request" && row.item.questionAnswer !== undefined
                ? {
                    ...row,
                    item: {
                      ...row.item,
                      questionAnswer: { ...row.item.questionAnswer, attachmentsByQuestionId: {} },
                    },
                  }
                : row,
            maxChars: input.maxCharsPerItem ?? DEFAULT_ITEM_MAX_CHARS,
            messagesByThreadId,
            ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
          })),
          newestFirst,
        );
        // A page cut short for size goes on from the last item kept, a whole one from its end.
        const whole = items.length === timeline.items.length;
        const first = whole || start === 0 ? span?.first : items[0]?.position;
        const last = whole || newestFirst ? span?.last : items.at(-1)?.position;
        const notes = [
          ...(items.some((item) => item.textTruncated) ? [THREAD_READ_TRUNCATED_NOTE] : []),
          ...(timeline.leftOut === true ? [LEFT_OUT_NOTE] : []),
        ];
        return {
          thread: described,
          items: items.map((item) => ({
            position: item.position,
            itemId: item.itemId,
            type: item.type,
            status: item.status,
            ...(item.type === "user_message" && item.createdBy !== null
              ? { createdBy: item.createdBy }
              : {}),
            ...(item.title === null ? {} : { title: item.title }),
            text: item.text,
            ...(item.textTruncated ? { textTruncated: true as const } : {}),
            ...(item.nextTextOffset == null ? {} : { nextTextOffset: item.nextTextOffset }),
            updatedAt: item.updatedAt,
          })),
          nextPosition: last ?? null,
          hasMore: timeline.hasMore || (!newestFirst && !whole),
          earlierPosition: timeline.hasEarlier || start > 0 ? (first ?? null) : null,
          ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof VmThreadsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(VmThreadsToolkit, make);
