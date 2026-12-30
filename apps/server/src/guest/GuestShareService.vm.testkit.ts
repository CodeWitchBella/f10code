import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import {
  type OrchestrationV2TurnItem,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeGuestGateway } from "../gateway/GatewayGuests.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as GuestShareService from "./GuestShareService.ts";
import {
  browser,
  instanceId,
  layerTest,
  ownerRun,
  PNG,
  threadId,
} from "./GuestShareService.test.ts";

it.effect.each([
  { isolation: "vm", served: false },
  { isolation: undefined, served: true },
] as const)(
  "serves a guest the host image a reply names only for a host thread (isolation: $isolation)",
  ({ isolation, served }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const guestShares = yield* GuestShareService.GuestShareService;
      const image = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/host.png`;
      yield* (yield* FileSystem.FileSystem).writeFile(image, PNG);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("vm-media:create"),
        threadId,
        projectId: ProjectId.make("project:vm-media"),
        title: "Shared thread",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...(isolation === undefined ? {} : { isolation }),
        createdBy: "user",
        creationSource: "web",
      });
      const shareId = yield* (yield* makeGuestGateway).create;
      yield* guestShares.create({ threadId, shareId });
      const guest = GuestShareId.make(shareId);
      yield* guestShares.redeem(guest, { name: "Sam" });
      const runId = yield* ownerRun;
      const now = yield* DateTime.now;
      const id = TurnItemId.make("item:vm-media");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:vm-media"),
            type: "turn-item.updated",
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              title: null,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("message:vm-media"),
              text: `![Shot](${image})`,
              streaming: false,
            },
          },
        ],
      });
      // Opening the stream sends the reply, which is what allows its images.
      yield* Stream.runDrain(Stream.take(yield* guestShares.stream(guest, browser), 2));
      const outcome = yield* guestShares.media(guest, image).pipe(
        Effect.map(({ path }) => path),
        Effect.catch(({ reason }) => Effect.succeed(reason)),
      );
      assert.equal(outcome, served ? image : "unavailable");
    }).pipe(Effect.scoped, Effect.provide(Layer.suspend(() => layerTest))),
);

const encodeEvents = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(Schema.Array(GuestStreamEvent))),
);

it.effect("never shows a guest what the thread may reach", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const guestShares = yield* GuestShareService.GuestShareService;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("vm-access:create"),
      threadId,
      projectId: ProjectId.make("project:vm-access"),
      title: "Shared thread",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      isolation: "vm",
      vmAccess: {
        network: { "snapshot.internal.example": true },
        handedOver: { [ThreadId.make("handed-over-snapshot")]: true },
      },
      toolOverrides: { mcpServers: { "private-tracker": true } },
      createdBy: "user",
      creationSource: "web",
    });
    const shareId = yield* (yield* makeGuestGateway).create;
    yield* guestShares.create({ threadId, shareId });
    const guest = GuestShareId.make(shareId);
    yield* guestShares.redeem(guest, { name: "Sam" });
    const events = yield* guestShares.stream(guest, browser);
    yield* orchestrator.dispatch({
      type: "thread.vm-access.update",
      commandId: CommandId.make("vm-access:update"),
      threadId,
      change: {
        credentials: { "live.internal.example": false },
        handedOver: { [ThreadId.make("handed-over-live")]: true },
      },
    });
    // Its event carries the whole thread again.
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("vm-access:rename"),
      threadId,
      title: "Renamed",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("vm-access:close"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.deepEqual(
      received.flatMap((event) =>
        event.type === "thread" && event.item.kind === "event" ? [event.item.event.type] : [],
      ),
      ["thread.metadata-updated"],
    );
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    assert.isDefined(thread.vmAccess?.credentials);
    assert.notMatch(yield* encodeEvents(received), /internal\.example|private-tracker|handed-over/);
  }).pipe(Effect.provide(Layer.suspend(() => layerTest))),
);

const encodeHistory = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(Schema.Array(OrchestrationV2ThreadHistoryPage))),
);

/** How the owner keeps the thread, and where it came from. Each says `kept-private`. */
const PRIVATE_THREAD_FIELDS = {
  branch: "kept-private",
  tags: ["kept-private"],
  group: { id: "group", name: "kept-private" },
  handoff: {
    state: "failed",
    handoffId: "handoff",
    environmentId: EnvironmentId.make("elsewhere"),
    label: "kept-private",
    lastError: "kept-private",
  },
  linkOrigin: { sessionId: "session", label: "kept-private" },
  delegatedFrom: {
    environmentId: EnvironmentId.make("elsewhere"),
    threadId: ThreadId.make("elsewhere"),
    title: "kept-private",
  },
  opens: { openedAt: 1, score: 1, picks: [{ query: "kept-private", at: 1 }] },
} as const;

/** What only the owner sees of a VM and their computer. Each says `kept-private` somewhere. */
const PRIVATE_ITEMS: ReadonlyArray<object> = [
  { type: "system_notice", message: "kept-private", networkBlocked: { hostname: "kept-private" } },
  {
    type: "system_notice",
    message: "A worktree stayed",
    vmWorktreeKept: { title: "kept-private", path: "/w", branch: null, reason: "changes" },
  },
  {
    type: "secret_request",
    label: "Password for kept-private",
    reason: "To push",
    vmCredential: { host: "kept-private", scheme: "bearer", reason: "To push" },
    secretStatus: "pending",
  },
  {
    type: "vm_task_limit_request",
    limits: { running: { current: 2, requested: 4 } },
    reason: "kept-private",
    limitStatus: "pending",
  },
];
const SETUP_NOTICE = {
  type: "system_notice",
  message: "The setup did not finish",
  vmSetupMissing: { reason: "script-failed", exitCode: 2, output: "kept-private" },
};

it.effect("leaves what is only the owner's out of every way a guest reads the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const guestShares = yield* GuestShareService.GuestShareService;
    const eventSink = yield* EventSink.EventSinkV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("private:create"),
      threadId,
      projectId: ProjectId.make("project:private"),
      title: "Shared thread",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: "/home/kept-private/worktree",
      createdBy: "user",
      creationSource: "web",
    });
    const shareId = yield* (yield* makeGuestGateway).create;
    yield* guestShares.create({ threadId, shareId });
    const guest = GuestShareId.make(shareId);
    yield* guestShares.redeem(guest, { name: "Sam" });
    const runId = yield* ownerRun;
    const now = yield* DateTime.now;
    let ordinal = 0;
    const event = (id: string) => ({
      id: EventId.make(`event:${id}`),
      threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
    });
    const item = (id: string, payload: object) => ({
      ...event(id),
      type: "turn-item.updated" as const,
      payload: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: (ordinal += 1),
        title: null,
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...payload,
      } as OrchestrationV2TurnItem,
    });
    const writePrivate = Effect.fnUntraced(function* (when: string) {
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* eventSink.write({
        events: [
          {
            ...event(`thread-${when}`),
            type: "thread.metadata-updated",
            payload: { ...thread, ...PRIVATE_THREAD_FIELDS },
          },
          {
            ...event(`visit-${when}`),
            type: "thread.visit-recorded",
            payload: { lastVisitedAt: now, opens: PRIVATE_THREAD_FIELDS.opens },
          },
          {
            ...event(`run-${when}`),
            type: "run.updated",
            payload: { ...runs[0]!, outputSchema: { title: "kept-private" } },
          },
          {
            ...event(`session-${when}`),
            type: "provider-session.updated",
            payload: {
              id: ProviderSessionId.make(`session-${when}`),
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/home/kept-private/project",
              model: null,
              capabilities: CodexProviderCapabilities,
              extensionStatuses: [{ key: "status", text: "kept-private" }],
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          ...PRIVATE_ITEMS.map((payload, index) => item(`private-${when}-${index}`, payload)),
          item(`setup-${when}`, SETUP_NOTICE),
        ],
      });
    });

    yield* writePrivate("old");
    yield* eventSink.write({
      events: Array.from({ length: 30 }, (_, index) =>
        item(`ask-${index}`, {
          type: "user_message",
          messageId: MessageId.make(`ask-${index}`),
          text: `Ask ${index}`,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          attachments: [],
        }),
      ),
    });
    yield* writePrivate("recent");
    const events = yield* guestShares.stream(guest, browser);
    yield* writePrivate("live");
    // Its event carries the whole thread again.
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("private:rename"),
      threadId,
      title: "Renamed",
    });

    for (const when of ["old", "recent", "live"]) {
      for (const index of PRIVATE_ITEMS.keys()) {
        const id = `private-${when}-${index}`;
        const refused = yield* Effect.flip(guestShares.item(guest, id));
        assert.equal(refused.reason, "unavailable", id);
      }
      const { item: setup } = yield* guestShares.item(guest, `setup-${when}`);
      assert.deepInclude(setup, { vmSetupMissing: { reason: "script-failed", exitCode: 2 } });
    }

    const opening = yield* Stream.runHead(
      Stream.filterMap(yield* guestShares.stream(guest, browser), (next) =>
        next.type === "thread" && next.item.kind === "snapshot"
          ? Result.succeed(next.item)
          : Result.failVoid,
      ),
    ).pipe(Effect.flatMap(Effect.fromOption));
    const pages: Array<OrchestrationV2ThreadHistoryPage> = [];
    let cursor = opening.historyCursor ?? null;
    while (cursor !== null) {
      const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(guest, cursor);
      pages.push(page);
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    // Every other row is still there, once, whichever page a hidden one was on.
    const rows = [
      ...pages.toReversed().flatMap((page) => page.items),
      ...opening.projection.visibleTurnItems,
    ];
    assert.deepEqual(
      rows.map((row) => row.sourceItemId).filter((id) => /^(ask|setup|private)-/.test(id)),
      [
        "setup-old",
        ...Array.from({ length: 30 }, (_, index) => `ask-${index}`),
        "setup-recent",
        "setup-live",
      ],
    );
    assert.notMatch(yield* encodeHistory(pages), /kept-private/);

    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("private:close"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.deepEqual(
      received.flatMap((next) =>
        next.type === "thread" && next.item.kind === "event" ? [next.item.event.type] : [],
      ),
      [
        "thread.metadata-updated",
        "run.updated",
        "provider-session.updated",
        "turn-item.updated",
        "thread.metadata-updated",
      ],
    );
    assert.notMatch(yield* encodeEvents(received), /kept-private/);
  }).pipe(Effect.provide(Layer.suspend(() => layerTest))),
);
