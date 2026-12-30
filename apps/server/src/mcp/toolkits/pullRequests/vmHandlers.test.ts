import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderChangeRequest,
  ProviderChangeRequestDetail,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import { makeMcpTestBaseLayer } from "../../../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import { VmForge } from "../../../vm/VmForge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as VmHandlers from "./vmHandlers.ts";
import { VmPullRequestsToolkit } from "./vmTools.ts";

const threadId = ThreadId.make("thread-vm");
const pullRequest = {
  host: "github.com",
  repository: "acme/web",
  number: 7,
  url: "https://github.com/acme/web/pull/7",
};

const item: ProviderChangeRequest = {
  number: 7,
  title: "Fix",
  url: pullRequest.url,
  author: null,
  headBranch: "fix",
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 1,
  deletions: 0,
  createdAt: "2026-12-26T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
  reviewRequestLogins: [],
  labels: [],
};
const detail: ProviderChangeRequestDetail = {
  ...item,
  body: "",
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
};

const watch = {
  startedAt: "2026-12-26T00:00:00.000Z",
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: "2026-12-26T00:00:00.000Z",
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};

const setup = Effect.fnUntraced(function* () {
  const asked: Array<object> = [];
  const watches: Array<object> = [];
  const world = {
    watched: [] as Array<number>,
    checks: [] as ProviderChangeRequestDetail["checks"],
  };
  const commands: Array<object> = [];
  const patch = "x".repeat(40_000);
  const layerForge = Layer.succeed(VmForge, {
    mayRead: () => Effect.succeed("yes"),
    promptRead: () => Effect.succeed(true),
    mayLink: () => Effect.succeed(true),
    watch: (_threadId, input, start) => {
      asked.push(input);
      const read = { ...detail, checks: world.checks };
      return Effect.map(start(pullRequest, read), (started) => ({
        pullRequest,
        detail: read,
        started,
      }));
    },
    list: (_threadId, input) => {
      asked.push(input);
      return Effect.succeed({ items: [item], truncated: true, continues: true });
    },
    read: (_threadId, input) => {
      asked.push(input);
      return Effect.succeed({
        pullRequest,
        detail,
        activity: {
          comments: [],
          commentCount: 0,
          commentsTruncated: false,
          reviewThreads: [],
          commits: [],
        },
        diff: { patch, truncated: false, nextCursor: "2" },
      });
    },
    checkLogs: () => Effect.die("unused"),
    open: (_threadId, _input, opened) =>
      Effect.as(opened(pullRequest), {
        pullRequest,
        found: {
          ...pullRequest,
          state: "open" as const,
          isDraft: false,
          headBranch: "fix",
          baseBranch: "main",
        },
        created: true,
      }),
  });
  const layerDependencies = Layer.mergeAll(
    layerForge,
    McpToolAccessTestkit.liveThreadsLayer,
    NodeCrypto.layer,
    Layer.succeed(PullRequestWatchService.PullRequestWatchService, {
      setWatching: (input) => {
        watches.push(input);
        const { number = 0 } = input.target;
        return Effect.succeed({
          ...pullRequest,
          number,
          watching: input.watching,
          wasWatching: !input.watching,
        });
      },
    }),
    Layer.effect(
      Orchestrator.OrchestratorV2,
      Effect.map(Orchestrator.OrchestratorV2, (real) => ({
        ...real,
        getThreadShell: (id: ThreadId) =>
          Effect.sync(() => ({
            ...McpToolAccessTestkit.liveThreadShell(id),
            pullRequests: world.watched.map((number) => ({
              ...pullRequest,
              number,
              source: "agent" as const,
              linkedAt: "2026-12-26T00:00:00.000Z",
              snapshot: null,
              stack: null,
              watch,
            })),
          })),
        dispatch: (command: object) => {
          commands.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      })),
    ).pipe(Layer.provide(makeMcpTestBaseLayer({ name: "mcp-vm-pull-requests" }))),
  );
  const toolkit = yield* VmPullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(VmHandlers.layer).pipe(Layer.provide(layerDependencies)),
    ),
  );
  const call = <Name extends keyof typeof VmPullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof VmPullRequestsToolkit.tools)[Name]>,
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
        capabilities: new Set(["pull-requests"] as const),
        issuedAt: 1,
      }),
      Effect.provide(layerDependencies),
    );
  return { asked, commands, watches, world, call };
});

it.effect("takes only cursors that can't widen a search, and pages a long diff", () =>
  Effect.gen(function* () {
    const { asked, call } = yield* setup();
    const { nextCursor } = yield* call("pull_request_list", {});
    yield* call("pull_request_list", { cursor: nextCursor! });
    expect(asked.at(-1)).toMatchObject({
      cursor: { updatedBefore: "2026-12-26T00:00:00Z", seenAt: [7] },
    });
    // The date goes into GitHub's search unquoted, where `repo:` would reach another repository.
    for (const updatedBefore of ["2026-12-26T00:00:00Z repo:acme/secret", "*"]) {
      const forged = Base64Url.encode(JSON.stringify({ updatedBefore, seenAt: [] }));
      expect(yield* call("pull_request_list", { cursor: forged }).pipe(Effect.flip)).toMatchObject({
        _tag: "PullRequestCursorInvalidError",
      });
    }
    expect(asked).toHaveLength(2);

    const first = yield* call("pull_request_read", { number: 7, include: ["diff"] });
    const second = yield* call("pull_request_read", { number: 7, cursor: first.diff!.nextCursor! });
    expect([first.diff!.patch!.length, second.diff!.patch!.length]).toEqual([32_000, 8_000]);
    yield* call("pull_request_read", { number: 7, cursor: second.diff!.nextCursor! });
    expect(asked.at(-1)).toMatchObject({ diff: { cursor: "2" } });
  }),
);

it.effect("links the pull request it opened to the calling thread", () =>
  Effect.gen(function* () {
    const { commands, call } = yield* setup();
    expect(yield* call("pull_request_create", { title: "Fix", body: "" })).toMatchObject({
      number: 7,
      created: true,
    });
    expect(commands).toMatchObject([
      { type: "thread.pull-request.link", threadId, ...pullRequest, source: "created" },
    ]);
  }),
);

it.effect("watches for the calling thread, and says which news brings no wake", () =>
  Effect.gen(function* () {
    const { asked, watches, world, call } = yield* setup();
    world.checks = [{ name: "lint", status: "failure", description: null, url: null }];
    const started = yield* call("watch_pull_request", { number: 7 });
    expect(started).toMatchObject({
      watching: true,
      next: expect.stringContaining("don't wait for a wake"),
    });
    const target = { host: "github.com", repository: "acme/web", number: 7 };
    expect(watches).toEqual([
      { threadId, target, watching: true, until: "checks", justRead: { checksPending: false } },
    ]);

    world.watched = [7, 9];
    const refused = yield* call("unwatch_pull_request", {}).pipe(Effect.flip);
    expect(refused).toMatchObject({ message: expect.stringContaining("#7, #9") });
    world.watched = [7];
    asked.length = 0;
    expect(yield* call("unwatch_pull_request", {})).toMatchObject({ number: 7, watching: false });
    expect(watches.at(-1)).toEqual({ threadId, target, watching: false });
    // Stopping works with Forge off, so it asks the forge nothing.
    expect(asked).toEqual([]);
  }),
);
