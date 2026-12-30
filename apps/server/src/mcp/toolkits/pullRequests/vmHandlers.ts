import { CommandId, type ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../../../sourceControl/threadPullRequests.ts";
import { VmForge, type VmPullRequestRef } from "../../../vm/VmForge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { checksSummary, conversationPage, readComment } from "./handlers.ts";
import {
  alreadyEndedWatchNext,
  CHILD_PULL_REQUEST_REPORT_NEXT,
  PullRequestCursorInvalidError,
  type ReadPullRequestResult,
  snoozedUnwatchNext,
} from "./tools.ts";
import { VmPullRequestNotWatchedError, VmPullRequestsToolkit } from "./vmTools.ts";

/** Keeps one page of a diff near the size of a page of the conversation. */
const DIFF_PAGE_CHARS = 32_000;

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
// The guest can write one itself, so only what is harmless in a request to GitHub decodes.
const ListCursor = Schema.Struct({
  updatedBefore: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u),
  ),
  seenAt: Schema.Array(Schema.Int).check(Schema.isMaxLength(100)),
});
const ReadCursor = Schema.Union([
  Schema.Struct({
    /** The host's own page; null for its first. */
    diff: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isPattern(/^[1-9]\d{0,6}$/u))),
    at: Offset,
  }),
  // Written by `conversationPage` for a comment it shortened.
  Schema.Struct({ fullComment: TrimmedNonEmptyString }),
  Schema.Struct({
    threads: Schema.NullOr(Offset),
    comments: Schema.NullOr(Offset),
    includeResolved: Schema.Boolean,
  }),
]);

const cursorCodec = <A, I>(schema: Schema.Codec<A, I>) => {
  const json = Schema.fromJsonString(schema);
  const encode = Schema.encodeSync(json);
  const decode = Schema.decodeUnknownEffect(json);
  return {
    encode: (value: A) => Base64Url.encode(encode(value)),
    decode: (cursor: string) =>
      Effect.fromResult(Base64Url.decodeString(cursor)).pipe(
        Effect.flatMap(decode),
        // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; a malformed cursor's decode detail adds nothing
        Effect.mapError(() => new PullRequestCursorInvalidError({})),
      ),
  };
};
const listCursors = cursorCodec(ListCursor);
const readCursors = cursorCodec(ReadCursor);

/** `passed` counts these together: neither keeps a pull request from merging. */
const settledSummary = (checks: ReadonlyArray<PullRequestCheck>) => {
  const { passed, skipped = 0, neutral = 0, ...rest } = checksSummary(checks);
  return { ...rest, passed: passed + skipped + neutral };
};

const noneFailed = (checks: ReadonlyArray<PullRequestCheck>) => {
  const { passed, pending, incomplete } = settledSummary(checks);
  return checks.length === 0
    ? "This PR has no checks so far. CI may not have started, or there is none."
    : `No check has failed${incomplete === true ? " as far as GitHub answered" : ""}: ${passed} passed or were skipped, ${pending} not done.`;
};

/**
 * Whether checks can still end after this read. All that did by the watch's own first read is then
 * news, since the agent may have ended its turn by then.
 */
const canStillEnd = (checks: ReadonlyArray<PullRequestCheck>) =>
  checks.length === 0 ||
  checks.some(({ status, placeholder }) => status === "pending" || placeholder === true);

/** Says nothing certain of a wake for these: watching again tells only what the last watch didn't. */
const knownAtStart = (checks: ReadonlyArray<PullRequestCheck>) => {
  const { failed, passed, pending } = settledSummary(checks);
  if (failed.length > 0) {
    return `${failed.length} of its checks already failed: read ci_logs now, and don't wait for a wake about those. T3 Code wakes you for later changes.`;
  }
  return passed > 0 && pending === 0 && !canStillEnd(checks)
    ? "Checks already pass on this head. Act on that now, and don't wait for a wake about them. T3 Code wakes you for later changes."
    : undefined;
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const forge = yield* VmForge;
  const random = yield* SecureRandom.SecureRandom;
  const watches = yield* PullRequestWatchService.PullRequestWatchService;

  const callingThread = McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
    Effect.map(({ thread }) => thread.threadId),
  );

  /** The server opened it, or found it by the thread's own branch, so the guest can't forge this. */
  const link = Effect.fn("VmPullRequests.link")(
    function* (threadId: ThreadId, pullRequest: VmPullRequestRef) {
      const thread = yield* engine.getThreadShell(threadId);
      if (thread === null) return;
      const linked = threadPullRequestsOf(thread).some(
        (known) =>
          known.source !== "stack-dismissed" && threadPullRequestKeysEqual(known, pullRequest),
      );
      if (linked) return;
      const uuid = yield* random.uuidV4();
      yield* engine.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`server:mcp-pr-create:${thread.id}:${uuid}`),
        threadId: thread.id,
        ...pullRequest,
        source: "created",
      });
    },
    // The pull request is open either way, and the agent must not think otherwise.
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not link a VM thread's pull request.", {
            threadId,
            cause,
          }),
        ),
      ),
  );

  const watchedBy = Effect.fn("VmPullRequests.watchedBy")(function* (threadId: ThreadId) {
    const thread = yield* engine.getThreadShell(threadId);
    return thread === null
      ? []
      : visibleThreadPullRequests(threadPullRequestsOf(thread)).filter(
          ({ watch }) => watch !== undefined,
        );
  });
  const setWatching = (
    threadId: ThreadId,
    { host, repository, number }: Pick<VmPullRequestRef, "host" | "repository" | "number">,
    justRead?: { readonly checksPending: boolean },
  ) =>
    watches
      .setWatching({
        threadId,
        target: { host, repository, number },
        watching: justRead !== undefined,
        ...(justRead === undefined ? {} : { until: "checks" as const, justRead }),
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "PullRequestWatchFromSubagentError" ||
          error._tag === "PullRequestWatchFailedError"
            ? error
            : new PullRequestWatchService.PullRequestWatchFailedError({ cause: error }),
        ),
      );

  return {
    pull_request_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const cursor =
          input.cursor === undefined ? undefined : yield* listCursors.decode(input.cursor);
        const page = yield* forge.list(threadId, {
          state: input.state ?? "open",
          limit: input.limit ?? 30,
          query: input.query,
          cursor: cursor && { ...cursor, delivered: 0 },
        });
        const last = page.items.at(-1)?.updatedAt;
        return {
          pullRequests: page.items.map((entry) => ({
            number: entry.number,
            title: entry.title,
            url: entry.url,
            author: entry.author?.login ?? null,
            headBranch: entry.headBranch,
            baseBranch: entry.baseBranch,
            state: entry.state,
            isDraft: entry.isDraft,
            reviewDecision: entry.reviewDecision ?? null,
            checksState: entry.checksState ?? null,
            updatedAt: entry.updatedAt,
          })),
          truncated: page.truncated,
          nextCursor:
            page.truncated && page.continues && last !== undefined
              ? listCursors.encode({
                  updatedBefore: last,
                  seenAt: [
                    ...(cursor?.updatedBefore === last ? cursor.seenAt : []),
                    ...page.items
                      .filter(({ updatedAt }) => updatedAt === last)
                      .map(({ number }) => number),
                  ].slice(-100),
                })
              : null,
        };
      }),
    ),

    pull_request_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const cursor =
          input.cursor === undefined ? undefined : yield* readCursors.decode(input.cursor);
        const diffFrom =
          cursor === undefined
            ? input.include?.includes("diff") === true
              ? { diff: null, at: 0 }
              : undefined
            : "diff" in cursor
              ? cursor
              : undefined;
        const wants = (section: "body" | "checks") =>
          cursor === undefined && input.include?.includes(section) === true;
        const start = (section: "threads" | "comments") =>
          cursor === undefined
            ? input.include?.includes(section) === true
              ? 0
              : null
            : "threads" in cursor
              ? cursor[section]
              : null;
        const from = { threads: start("threads"), comments: start("comments") };
        const { pullRequest, detail, activity, diff } = yield* forge.read(threadId, {
          number: input.number,
          ...(diffFrom === undefined ? {} : { diff: { cursor: diffFrom.diff ?? undefined } }),
        });
        const fullComment =
          cursor !== undefined && "fullComment" in cursor ? cursor.fullComment : undefined;
        const page =
          fullComment !== undefined
            ? {
                threads: [],
                comments: activity.comments
                  .filter(({ id }) => id === fullComment)
                  .map((comment) => readComment(comment, true)),
                next: null,
              }
            : from.threads === null && from.comments === null
              ? undefined
              : conversationPage(
                  activity,
                  from,
                  cursor !== undefined && "threads" in cursor
                    ? cursor.includeResolved
                    : input.includeResolved === true,
                );
        const end = (diffFrom?.at ?? 0) + DIFF_PAGE_CHARS;
        return {
          ...pullRequest,
          title: detail.title,
          state: detail.state,
          isDraft: detail.isDraft,
          author: detail.author?.login ?? null,
          headBranch: detail.headBranch,
          baseBranch: detail.baseBranch,
          headSha: detail.headSha ?? null,
          mergeability: detail.mergeability,
          behindBy: detail.behindBy ?? null,
          autoMergeEnabled: detail.autoMergeEnabled ?? null,
          checks: checksSummary(detail.checks),
          watching: (yield* watchedBy(threadId).pipe(Effect.orElseSucceed(() => []))).some((link) =>
            threadPullRequestKeysEqual(link, pullRequest),
          ),
          unresolvedThreads: activity.reviewThreads.filter(({ isResolved }) => !isResolved).length,
          ...(activity.reviewThreadsTruncated === true
            ? { unresolvedThreadsTruncated: true as const }
            : {}),
          ...(wants("body") ? { body: detail.body } : {}),
          ...(wants("checks")
            ? {
                checkRuns: detail.checks.map(({ description, ...check }) =>
                  description === null ? check : { ...check, description },
                ),
              }
            : {}),
          ...(page === undefined
            ? {}
            : {
                conversation: {
                  ...(from.threads === null
                    ? {}
                    : {
                        reviewThreads: page.threads.map((thread) => ({
                          id: thread.id,
                          path: thread.path,
                          line: thread.line,
                          isResolved: thread.isResolved,
                          isOutdated: thread.isOutdated,
                          comments: thread.comments.map((comment) => ({
                            author: comment.author?.login ?? null,
                            body: comment.body,
                            createdAt: comment.createdAt,
                            ...(comment.editedAt ? { editedAt: comment.editedAt } : {}),
                          })),
                          moreComments: thread.nextCommentsCursor !== undefined,
                        })),
                      }),
                  ...(from.comments === null && fullComment === undefined
                    ? {}
                    : { comments: page.comments }),
                  truncated:
                    (from.comments !== null && activity.commentsTruncated) ||
                    (from.threads !== null && activity.reviewThreadsTruncated === true),
                  nextCursor: page.next === null ? null : readCursors.encode(page.next),
                },
              }),
          ...(diff === undefined || diffFrom === undefined
            ? {}
            : {
                diff: {
                  patch: diff.patch.slice(diffFrom.at, end),
                  truncated: diff.truncated,
                  nextCursor:
                    end < diff.patch.length
                      ? readCursors.encode({ diff: diffFrom.diff, at: end })
                      : diff.nextCursor === null
                        ? null
                        : readCursors.encode({ diff: diff.nextCursor, at: 0 }),
                },
              }),
        } satisfies ReadPullRequestResult & { readonly watching: boolean };
      }),
    ),

    ci_logs: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { pullRequest, checks, all } = yield* forge.checkLogs(yield* callingThread, {
          number: input.number,
          check: input.check,
          tailLines: input.tailLines ?? 200,
        });
        return {
          ...pullRequest,
          checks,
          ...(checks.length === 0 ? { note: noneFailed(all) } : {}),
        };
      }),
    ),

    pull_request_create: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const { pullRequest, found, created } = yield* forge.open(
          threadId,
          {
            title: input.title,
            body: input.body,
            base: input.base,
            draft: input.draft === true,
          },
          (opened) => link(threadId, opened),
        );
        const thread = yield* engine
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        return {
          ...pullRequest,
          headBranch: found.headBranch,
          created,
          ...(created
            ? {}
            : {
                note: `The branch already had this open PR, into ${found.baseBranch}. Its title, text and base are as they were. It shows the branch as it is on the remote.`,
              }),
          ...(thread?.lineage.relationshipToParent === "subagent"
            ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
            : {}),
        };
      }),
    ),

    watch_pull_request: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const { pullRequest, detail, started } = yield* forge.watch(
          threadId,
          input,
          (found, { checks }) =>
            setWatching(threadId, found, { checksPending: canStillEnd(checks) }),
        );
        const state = started === undefined ? detail.state : started.state;
        if (state === "merged" || state === "closed") {
          return {
            ...pullRequest,
            watching: false,
            wasWatching: started?.wasWatching ?? false,
            state,
            next: alreadyEndedWatchNext(state),
          };
        }
        const next = knownAtStart(detail.checks);
        return {
          ...pullRequest,
          watching: started?.watching ?? false,
          wasWatching: started?.wasWatching ?? false,
          ...(next === undefined || started?.wasWatching === true ? {} : { next }),
        };
      }),
    ),

    // Stopping needs no access: it reads nothing from the forge.
    unwatch_pull_request: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const watched = yield* watchedBy(threadId).pipe(
          Effect.mapError(
            (cause) => new PullRequestWatchService.PullRequestWatchFailedError({ cause }),
          ),
        );
        const link =
          input.number === undefined && watched.length === 1
            ? watched[0]
            : watched.find(({ number }) => number === input.number);
        if (link === undefined) {
          return yield* new VmPullRequestNotWatchedError({
            watched: watched.map(({ number }) => number),
          });
        }
        const { host, repository, number, url, watching, wasWatching, snoozedUntil } =
          yield* setWatching(threadId, link);
        return {
          host,
          repository,
          number,
          url,
          watching,
          wasWatching,
          ...(snoozedUntil === undefined
            ? {}
            : { snoozedUntil, next: snoozedUnwatchNext(snoozedUntil) }),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof VmPullRequestsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(VmPullRequestsToolkit, make);
