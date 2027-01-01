import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EventId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import type { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import type {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  createAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as GatewayGuests from "../gateway/GatewayGuests.ts";
import { GUEST_TTL_MS, makeGuestGateway } from "../gateway/GatewayGuests.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GuestShareReconciler from "./GuestShareReconciler.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as GuestShareService from "./GuestShareService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share-service" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const layerProviders = ProviderRegistry.layerEmpty;
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-guest-share-" });
// The real cleanup also closes terminals, previews and devices; these tests only need the files gone.
const layerCleanup = Layer.effect(
  ResourceCleanupService.ResourceCleanupService,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupVm: () => Effect.void,
      cleanupAgentSessions: () => Effect.void,
      listHtmlRenderIds: () => Effect.succeed([]),
      cleanupAttachments: (attachmentIds) =>
        Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
            return path === null ? Effect.void : fileSystem.remove(path).pipe(Effect.orDie);
          },
          { discard: true },
        ),
    };
  }),
).pipe(
  Layer.provide(layerConfig),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerAnalytics = Layer.succeed(
  AnalyticsService.AnalyticsService,
  makeTestAnalytics(() => Effect.succeed(true)),
);
const layerWithoutReconciler = GatewayGuests.layer.pipe(
  Layer.provideMerge(
    CommandOutputHub.layer.pipe(
      Layer.provideMerge(layerOrchestration.pipe(Layer.provide(layerCleanup))),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = GuestShareService.layer.pipe(
  Layer.provideMerge(GuestShareReconciler.layer),
  Layer.provide(layerProviders),
  Layer.provide(layerAnalytics),
  Layer.provideMerge(layerWithoutReconciler),
);
const threadId = ThreadId.make("thread:guest-share-service");

const createThread = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:guest-share-service"),
    title: "Review me",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const shareThreadFor = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* createThread(threadId);
  const guestShares = yield* GuestShareService.GuestShareService;
  const gateway = yield* makeGuestGateway;
  const shareId = yield* gateway.create;
  yield* guestShares.create({ threadId, shareId });
  return { orchestrator, guestShares, gateway, guest: GuestShareId.make(shareId) };
});
const shareThread = shareThreadFor(threadId);
const browser = AuthSessionId.make("guest-browser");
/** A guest of the gateway that no thread has. */
const stranger = GuestShareId.make("stranger".padEnd(22, "A"));

it.effect("lets every browser in as the one named guest until the owner stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest } = yield* shareThread;
    assert.equal((yield* Effect.flip(guestShares.stream(guest, browser))).reason, "unnamed");
    assert.equal((yield* guestShares.session(guest)).guestName, null);
    assert.equal((yield* guestShares.redeem(guest, { name: "Sam" })).guestName, "Sam");
    // A second browser that asked before the first one answered.
    assert.equal((yield* guestShares.redeem(guest, { name: "Eve" })).guestName, "Sam");
    yield* guestShares.session(guest);

    const events = yield* guestShares.stream(guest, browser);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-guest-share"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.deepEqual(
      received.map((event) => (event.type === "thread" ? event.item.kind : event.type)),
      ["view", "snapshot", "ended"],
    );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(guest, browser))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.session(guest))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("streams the owner's thread events after the share and a snapshot", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const events = yield* guestShares.stream(guest, browser);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message"),
      threadId,
      messageId: MessageId.make("message:owner"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-after-message"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.equal(received.at(-1)?.type, "ended");
    const turnItems = received.flatMap((event) =>
      event.type === "thread" &&
      event.item.kind === "event" &&
      event.item.event.type === "turn-item.updated"
        ? [event.item.event.payload]
        : [],
    );
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
      ["Fix the login bug"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts a stream with the runs and items already in the thread", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message-before"),
      threadId,
      messageId: MessageId.make("message:before"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const [view, snapshot] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(guest, browser), 2)),
    );
    assert.equal(view?.type, "view");
    if (snapshot?.type !== "thread" || snapshot.item.kind !== "snapshot") {
      return assert.fail("Expected the thread snapshot second.");
    }
    assert.equal(snapshot.item.projection.runs.length, 1);
    assert.include(
      snapshot.item.projection.visibleTurnItems.map((row) => row.item.type),
      "user_message",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "encodes live streaming updates as fused text-delta frames when textDeltas is enabled",
  () =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, guest } = yield* shareThread;
      yield* guestShares.redeem(guest, { name: "Sam" });
      const eventSink = yield* EventSink.EventSinkV2;
      const runId = yield* ownerRun;
      const now = yield* DateTime.now;
      const messageId = MessageId.make("msg:delta");
      const itemId = TurnItemId.make("item:delta");

      const collecting = yield* Stream.runCollect(
        yield* guestShares.stream(guest, browser, {
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
          textDeltas: true,
          compactItemBodies: true,
          pruneOffWindowMessages: true,
        }),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const writeChunk = (index: number, text: string, streaming: boolean) =>
        eventSink.write({
          events: [
            {
              id: EventId.make(`evt:delta-msg-${index}`),
              type: "message.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                streaming,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`evt:delta-item-${index}`),
              type: "turn-item.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                type: "assistant_message",
                messageId,
                text,
                streaming,
                status: streaming ? "running" : "completed",
                title: null,
                startedAt: now,
                completedAt: streaming ? null : now,
                updatedAt: now,
              },
            },
          ],
        });

      yield* writeChunk(1, "Hello ", true);
      yield* TestClock.adjust("60 millis");
      yield* writeChunk(2, "Hello world!", false);
      yield* TestClock.adjust("60 millis");
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("close:delta"),
        threadId,
      });

      const received = Array.from(yield* Fiber.join(collecting));
      const deltas = received.flatMap((event) =>
        event.type === "thread" && event.item.kind === "text-delta" ? [event.item] : [],
      );
      assert.equal(deltas.length, 1);
      const delta = deltas[0]!;
      if (delta.target !== "message") {
        return assert.fail(`Expected a message text-delta, got ${delta.target}`);
      }
      assert.equal(delta.offset, 6);
      assert.equal(delta.chunk, "world!");
      assert.equal(delta.done, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses new links and every guest request while the beta is off", () =>
  Effect.gen(function* () {
    const { guestShares, gateway, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(guest, browser)).pipe(
      Effect.forkChild,
    );
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ guestSharingEnabled: false });
    // No `ended`: the page may reconnect once it is on again.
    const received = Array.from(yield* Fiber.join(collecting));
    assert.isFalse(received.some((event) => event.type === "ended"));
    const refused = guestShares.create({ threadId, shareId: yield* gateway.create });
    assert.equal((yield* Effect.flip(refused)).reason, "disabled");
    assert.equal((yield* Effect.flip(guestShares.session(guest))).reason, "paused");
    // Turning it back on lets the same guest back in.
    yield* settings.updateSettings({ guestSharingEnabled: true });
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.session(guest))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ends an open guest stream when the link expires", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(guest, browser)).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("25 hours");
    const received = Array.from(yield* Fiber.join(collecting));
    assert.equal(received.at(-1)?.type, "ended");
  }).pipe(Effect.provide(layerTest)),
);

const ownerRun = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("owner-message-for-command"),
    threadId,
    messageId: MessageId.make("message:command"),
    text: "Build it",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs } = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
    .projection;
  return runs[0]!.id;
});

const writeItem = (
  id: string,
  fields:
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
        "type" | "status" | "input" | "output" | "savedOutputPath"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "type" | "status" | "fileName" | "diffStr" | "oldStr" | "newStr"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
        "type" | "status" | "toolName" | "input" | "output"
      >,
) =>
  Effect.gen(function* () {
    const runId = yield* ownerRun;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            startedAt: now,
            completedAt: fields.status === "running" ? null : now,
            updatedAt: now,
            ...fields,
          },
        },
      ],
    });
    return TurnItemId.make(id);
  });

it.effect("gives the guest a command's detail and output, but no file diffs", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const command = yield* writeItem("item:command", {
      type: "command_execution",
      status: "completed",
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: "/home/private/tool-results/log.txt",
    });

    const detail = (yield* guestShares.item(guest, command)).item;
    assert.deepInclude(detail, {
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: null,
    });
    const edit = yield* writeItem("item:edit", {
      type: "file_change",
      status: "completed",
      fileName: "src/auth.ts",
      diffStr: "-const token = 1;\n+const token = 2;\n",
    });
    const write = yield* writeItem("item:write", {
      type: "file_change",
      status: "completed",
      fileName: "src/config.ts",
      oldStr: "",
      newStr: "export const key = 1;\n",
    });
    for (const [id, fileName] of [
      [edit, "src/auth.ts"],
      [write, "src/config.ts"],
    ] as const) {
      const change = (yield* guestShares.item(guest, id)).item;
      assert.deepInclude(change, { type: "file_change", fileName });
      assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
    }
    const frames = Array.from(
      yield* Stream.runCollect(yield* guestShares.commandOutput(guest, browser, command)),
    );
    assert.deepEqual(frames, [
      {
        kind: "replace",
        text: "/work/src/auth.ts\n",
        savedOutputPath: null,
        truncated: false,
        running: false,
      },
    ]);
    // Only as the thread's guest, and only for an item of this thread.
    const refused: ReadonlyArray<Effect.Effect<unknown, GuestShareService.GuestShareAccessError>> =
      [
        guestShares.item(stranger, command),
        guestShares.commandOutput(stranger, browser, command),
        guestShares.item(guest, "item:elsewhere"),
      ];
    for (const request of refused) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(request)));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives the guest a failed edit without the text it tried to write", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const failedEdit = (id: string) =>
      writeItem(id, {
        type: "file_change",
        status: "failed",
        fileName: "src/auth.ts",
        diffStr: "-const token = 1;\n+const token = 2;\n",
      });
    const before = yield* failedEdit("item:failed-before");

    const events = yield* guestShares.stream(guest, browser);
    const during = yield* failedEdit("item:failed-during");
    const detail = (yield* guestShares.item(guest, before)).item;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-after-failed-edit"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    const changes = received.flatMap((event) => {
      if (event.type !== "thread") return [];
      if (event.item.kind === "snapshot") {
        return [
          ...event.item.projection.turnItems,
          ...event.item.projection.visibleTurnItems.map((row) => row.item),
        ];
      }
      return event.item.kind === "event" && event.item.event.type === "turn-item.updated"
        ? [event.item.event.payload]
        : [];
    });
    const failed = changes.filter((item) => item.type === "file_change");
    assert.includeMembers(
      failed.map((item) => item.id),
      [before, during],
    );
    for (const change of [...failed, detail]) {
      assert.deepInclude(change, { status: "failed", fileName: "src/auth.ts" });
      assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("pages the guest back through turns older than the stream's snapshot", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const runId = yield* ownerRun;
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const shot = `${directory}/old.png`;
    yield* fileSystem.writeFile(shot, PNG);
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const base = { threadId, runId, nodeId: null, providerThreadId: null, providerTurnId: null };
    const turnItem = (id: string, ordinal: number, payload: object) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        ...base,
        id: TurnItemId.make(id),
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        ...payload,
      } as OrchestrationV2TurnItem,
    });
    yield* eventSink.write({
      events: [
        turnItem("item:old-edit", 1, {
          type: "file_change",
          status: "failed",
          fileName: "src/auth.ts",
          diffStr: "-const token = 1;\n+const token = 2;\n",
        }),
        turnItem("item:old-image", 2, {
          type: "assistant_message",
          text: `![Old](${shot})`,
          streaming: false,
        }),
        ...Array.from({ length: 30 }, (_, index) =>
          turnItem(`item:ask-${index}`, index + 3, {
            type: "user_message",
            text: `Ask ${index}`,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          }),
        ),
      ],
    });

    const [, opening] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(guest, browser), 2)),
    );
    if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
      return assert.fail("Expected the thread snapshot second.");
    }
    const ids = (rows: ReadonlyArray<{ readonly sourceItemId: string }>) =>
      rows.map((row) => row.sourceItemId);
    assert.notInclude(ids(opening.item.projection.visibleTurnItems), "item:old-image");
    let cursor = opening.item.historyCursor ?? null;
    assert.isNotNull(cursor);
    // The page has not shown the old reply yet, so its image does not load.
    assert.equal((yield* Effect.flip(guestShares.media(guest, shot))).reason, "unavailable");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.history(stranger, cursor!))));

    const older: Array<string> = [];
    while (cursor !== null) {
      const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(guest, cursor);
      older.push(...ids(page.items));
      for (const { item } of page.items) assert.notProperty(item, "diffStr");
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.includeMembers(older, ["item:old-image", "item:old-edit"]);
    assert.deepStrictEqual(yield* guestShares.media(guest, shot), {
      path: shot,
      mimeType: "image/png",
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["thread.guest-share.close", "thread.archive"] as const)(
  "ends a running command's output on %s",
  (type) =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, guest } = yield* shareThread;
      const commandOutputs = yield* CommandOutputHub.CommandOutputHub;
      yield* guestShares.redeem(guest, { name: "Sam" });
      const command = yield* writeItem("item:running", {
        type: "command_execution",
        status: "running",
        input: "ls /work/src",
        output: "before-close\n",
      });
      const opened = yield* Deferred.make<void>();
      const collecting = yield* (yield* guestShares.commandOutput(guest, browser, command)).pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(opened);
      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make(`${type}-during-command`),
        threadId,
      });
      yield* commandOutputs.append({ threadId, itemId: command, chunk: "SECRET_AFTER_CLOSE\n" });
      yield* TestClock.adjust("1 second");
      const frames = Array.from(yield* Fiber.join(collecting));
      assert.isFalse(frames.some((frame) => frame.text.includes("SECRET_AFTER_CLOSE")));
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(guestShares.commandOutput(guest, browser, command))),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ends a running command's output when the link expires", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* shareThread;
    yield* guestShares.redeem(guest, { name: "Sam" });
    const command = yield* writeItem("item:running", {
      type: "command_execution",
      status: "running",
      input: "ls /work/src",
      output: "before-expiry\n",
    });
    const opened = yield* Deferred.make<void>();
    const collecting = yield* (yield* guestShares.commandOutput(guest, browser, command)).pipe(
      Stream.tap(() => Deferred.succeed(opened, undefined)),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(opened);
    yield* TestClock.adjust(GUEST_TTL_MS - 1);
    assert.isUndefined(collecting.pollUnsafe());
    yield* TestClock.adjust(2);
    assert.isDefined(collecting.pollUnsafe());
  }).pipe(Effect.provide(layerTest)),
);

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const MIB = 1024 * 1024;

/** Files as the multipart parser leaves them: on disk, with the browser's name and type. */
const uploadsOf = Effect.fn(function* (
  files: ReadonlyArray<{
    readonly name: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  return yield* Effect.forEach(files, (file, index) => {
    const path = `${directory}/${index}`;
    return fileSystem
      .writeFile(path, file.bytes)
      .pipe(Effect.as({ name: file.name, contentType: file.contentType, path }));
  });
});
const png = (name: string, sizeBytes = PNG.length) => {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set(PNG);
  return { name, contentType: "image/png", bytes };
};

/** Every stored attachment file. */
const storedFiles = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readDirectory(attachmentsDir).pipe(Effect.orElseSucceed(() => []));
});

const joinedGuest = Effect.gen(function* () {
  const shared = yield* shareThread;
  yield* shared.guestShares.redeem(shared.guest, { name: "Sam" });
  return { ...shared, shareId: shared.guest };
});

/** The guest the gateway is told to drop next, a moment after its share ended here. */
const nextRemoval = Effect.fn(function* (gateway: Effect.Success<typeof makeGuestGateway>) {
  const removal = yield* Queue.take(gateway.revocations).pipe(
    Effect.forkChild({ startImmediately: true }),
  );
  while (removal.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
  return yield* Fiber.join(removal);
});

/** Completes once the thread's share is as `done` wants it. */
const shareBecomes = Effect.fn(function* (
  id: ThreadId,
  done: (share: ThreadGuestShare | null) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.streamStoredEventsFrom({ threadId: id, afterSequence: 0 }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "thread.guest-share-updated" && done(event.payload.guestShare ?? null),
    ),
    Stream.runHead,
  );
});

it.effect("takes a guest only once it is listed, while its link is open, and only once", () =>
  Effect.gen(function* () {
    const { guestShares, gateway, guest } = yield* shareThread;
    const early = yield* gateway.makeGuest;
    const creating = yield* guestShares
      .create({ threadId, shareId: early.shareId })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* gateway.add(early);
    const { share } = yield* Fiber.join(creating);
    assert.deepInclude(share, { id: GuestShareId.make(early.shareId), linkOpen: true });
    assert.equal(Date.parse(share.expiresAt), early.expiresAt);
    // The link it replaced is gone everywhere, and can't come back on another thread.
    assert.deepEqual(yield* nextRemoval(gateway), {
      type: "revokeGuest",
      shareId: RtcGuestShareId.make(guest),
    });
    const refusal = (shareId: RtcGuestShareId) =>
      Effect.map(Effect.flip(guestShares.create({ threadId, shareId })), ({ reason }) => reason);
    assert.equal(yield* refusal(RtcGuestShareId.make(guest)), "link_used");
    assert.equal(yield* refusal(early.shareId), "link_used");

    const closed = yield* gateway.create;
    yield* gateway.closeLink(closed);
    assert.equal(yield* refusal(closed), "link_unavailable");
    const missing = yield* refusal(RtcGuestShareId.make(stranger)).pipe(Effect.forkChild);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Fiber.join(missing), "link_unavailable");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("revokes the guest at the gateway when its thread stops having it", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, gateway, guest } = yield* joinedGuest;
    const shareId = RtcGuestShareId.make(guest);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close-link",
      commandId: CommandId.make("close-link"),
      threadId,
      shareId: guest,
    });
    assert.deepEqual(yield* Queue.take(gateway.revocations), { type: "revokeGuestLink", shareId });
    // The browsers that joined stay.
    yield* guestShares.session(guest);
    const watching = yield* Stream.runCollect(yield* guestShares.stream(guest, browser)).pipe(
      Effect.forkChild,
    );

    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive-shared"),
      threadId,
    });
    // Its browsers read that it ended before the gateway cuts them off.
    assert.equal(Array.from(yield* Fiber.join(watching)).at(-1)?.type, "ended");
    assert.equal(yield* Queue.size(gateway.revocations), 0);
    assert.deepEqual(yield* nextRemoval(gateway), { type: "revokeGuest", shareId });

    // A guest whose create failed here has no thread either.
    const orphan = yield* gateway.create;
    const failed = yield* Effect.flip(guestShares.create({ threadId, shareId: orphan }));
    assert.equal(failed.reason, "thread_unavailable");
    assert.deepEqual(yield* nextRemoval(gateway), {
      type: "revokeGuest",
      shareId: orphan,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("follows the gateway when it closes a link or drops the guest", () =>
  Effect.gen(function* () {
    const { guestShares, gateway, guest } = yield* joinedGuest;
    const watching = yield* Stream.runCollect(yield* guestShares.stream(guest, browser)).pipe(
      Effect.forkChild,
    );
    yield* gateway.closeLink(guest);
    yield* shareBecomes(threadId, (share) => share?.linkOpen === false);
    assert.isUndefined(watching.pollUnsafe());
    yield* gateway.drop(guest);
    assert.equal(Array.from(yield* Fiber.join(watching)).at(-1)?.type, "ended");
    assert.equal(yield* Queue.size(gateway.revocations), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps an expired share with waiting messages until the owner has answered them", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, gateway, guest, shareId } = yield* joinedGuest;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const quiet = ThreadId.make("thread:quiet");
    yield* shareThreadFor(quiet);
    yield* guestShares.submit(guest, { shareId, text: "One" }, yield* uploadsOf([png("a.png")]));
    yield* guestShares.submit(guest, { shareId, text: "Two" }, []);
    const [first, second] = yield* waitingMessages;

    // The gateway still lists both when their time is up.
    yield* TestClock.adjust(GUEST_TTL_MS);
    yield* shareBecomes(quiet, (share) => share === null);
    yield* shareBecomes(threadId, (share) => share?.linkOpen === false);
    assert.equal((yield* Effect.flip(guestShares.session(guest))).reason, "inactive");
    const shell = yield* projections.getThreadShell(threadId);
    assert.deepInclude(shell?.guestShare, { id: guest, linkOpen: false, guestName: "Sam" });
    assert.equal(shell?.pendingGuestMessageCount, 2);

    // Then it lists neither. A share it drops before its time closes, waiting messages or not.
    const early = ThreadId.make("thread:early");
    const other = yield* shareThreadFor(early);
    yield* guestShares.redeem(other.guest, { name: "Eve" });
    yield* guestShares.submit(other.guest, { shareId: other.guest, text: "Lost" }, []);
    yield* gateway.update(() => []);
    yield* shareBecomes(early, (share) => share === null);
    assert.lengthOf(yield* waitingMessages, 2);
    assert.equal(yield* Queue.size(gateway.revocations), 0);

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-after-expiry"),
      threadId,
      messageId: MessageId.make("message:after-expiry"),
      guestMessageId: first!.id,
      text: "",
      attachments: [...first!.attachments!],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    assert.deepEqual(
      (yield* waitingMessages).map((message) => message.status),
      ["sent", "pending"],
    );
    yield* orchestrator.dispatch({
      type: "thread.guest-message.dismiss",
      commandId: CommandId.make("dismiss-after-expiry"),
      threadId,
      guestMessageId: second!.id,
    });
    yield* shareBecomes(threadId, (share) => share === null);
    const closed = yield* projections.getThreadShell(threadId);
    assert.isUndefined(closed?.guestShare);
    assert.equal(closed?.pendingGuestMessageCount, 0);
    // The sent message keeps its file.
    yield* worker.drain();
    const sentFile = first!.attachments![0]!.id;
    assert.isTrue((yield* storedFiles).some((entry) => entry.startsWith(sentFile)));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("brings both sides in line after a restart between the halves of a change", () =>
  Effect.gen(function* () {
    // As a restart leaves them: a share here the gateway doesn't have, and a guest there no thread has.
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* shareThreadFor(ThreadId.make("thread:before"));
    const gateway = yield* makeGuestGateway;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("open-left-over"),
      threadId: ThreadId.make("thread:before"),
      shareId: stranger,
      expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
    });
    yield* shareBecomes(ThreadId.make("thread:before"), (share) => share === null);

    // The link that one replaced.
    yield* nextRemoval(gateway);
    const unclaimed = yield* gateway.create;
    yield* TestClock.adjust("59 seconds");
    assert.equal(yield* Queue.size(gateway.revocations), 0);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* nextRemoval(gateway), {
      type: "revokeGuest",
      shareId: unclaimed,
    });
  }).pipe(Effect.provide(layerTest)),
);

const waitingMessages = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
  return thread.guestShare?.messages ?? [];
});

it.effect("refuses too many files, too many bytes, and images that are not what they say", () =>
  Effect.gen(function* () {
    const { guestShares, guest, shareId } = yield* joinedGuest;
    const before = yield* storedFiles;
    const refused = [
      ["too_many_files", [1, 2, 3, 4, 5].map((index) => png(`${index}.png`))],
      ["too_large", [png("big.png", 10 * MIB + 1)]],
      ["unsupported_file", [{ name: "logo.svg", contentType: "image/svg+xml", bytes: PNG }]],
      [
        "unsupported_file",
        [{ name: "page.png", contentType: "image/png", bytes: new TextEncoder().encode("<html>") }],
      ],
      [
        "unsupported_file",
        [{ name: "empty.txt", contentType: "text/plain", bytes: new Uint8Array() }],
      ],
    ] as const;
    for (const [reason, files] of refused) {
      const error = yield* Effect.flip(
        guestShares.submit(guest, { shareId, text: "Look" }, yield* uploadsOf(files)),
      );
      assert.equal(error.reason, reason);
    }
    // Nothing is kept from a refused message, and no message waits.
    assert.deepEqual(yield* storedFiles, before);
    assert.deepEqual(yield* waitingMessages, []);

    const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const notes = docxFixture(docxParagraph("Available"));
    yield* guestShares.submit(
      guest,
      { shareId, text: "" },
      yield* uploadsOf([
        png("screen.png"),
        // A direction override would make this name read as a PDF.
        {
          name: "notes\u202Efdp.html",
          contentType: "text/html",
          bytes: new TextEncoder().encode("<b>"),
        },
        {
          name: "notes.docx",
          contentType: DOCX_MIME,
          bytes: notes,
        },
      ]),
    );
    const [message] = yield* waitingMessages;
    assert.deepEqual(
      message?.attachments?.map(({ type, name, mimeType, sizeBytes }) => ({
        type,
        name,
        mimeType,
        sizeBytes,
      })),
      [
        { type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: PNG.length },
        { type: "file", name: "notes_fdp.html", mimeType: "text/html", sizeBytes: 3 },
        { type: "file", name: "notes.docx", mimeType: DOCX_MIME, sizeBytes: notes.length },
      ],
    );
    // No parser has opened it: the owner hasn't sent the message.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const document = resolveAttachmentPath({
      attachmentsDir,
      attachment: message!.attachments![2]!,
    });
    assert.isNotNull(document);
    assert.isUndefined(yield* DocumentText.resolveExtractedTextPath(document));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("deletes a waiting message's files when the owner dismisses it or stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest, shareId } = yield* joinedGuest;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* guestShares.submit(guest, { shareId, text: "First" }, yield* uploadsOf([png("a.png")]));
    yield* guestShares.submit(guest, { shareId, text: "Second" }, yield* uploadsOf([png("b.png")]));
    const [first, second] = yield* waitingMessages;
    const fileOf = (message: typeof first) => message!.attachments![0]!.id;
    const stored = yield* storedFiles;
    assert.isTrue(stored.some((entry) => entry.startsWith(fileOf(first))));

    yield* orchestrator.dispatch({
      type: "thread.guest-message.dismiss",
      commandId: CommandId.make("dismiss-first"),
      threadId,
      guestMessageId: first!.id,
    });
    yield* worker.drain();
    const afterDismiss = yield* storedFiles;
    assert.isFalse(afterDismiss.some((entry) => entry.startsWith(fileOf(first))));
    assert.isTrue(afterDismiss.some((entry) => entry.startsWith(fileOf(second))));
    // A dismissed message's file is no longer the guest's to load.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.attachment(guest, fileOf(first)))));

    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-with-files"),
      threadId,
    });
    yield* worker.drain();
    assert.isFalse((yield* storedFiles).some((entry) => entry.startsWith(fileOf(second))));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("sends a guest's files as the guest's message and keeps them the guest's to load", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest, shareId } = yield* joinedGuest;
    yield* guestShares.submit(
      guest,
      { shareId, text: "See this" },
      yield* uploadsOf([png("a.png")]),
    );
    const [message] = yield* waitingMessages;
    const pending = message!.attachments!;
    // Served while it waits.
    const served = yield* guestShares.attachment(guest, pending[0]!.id);
    assert.equal(served.attachment.mimeType, "image/png");

    // The day-old pending-upload sweep leaves a waiting guest's files alone.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    // Any pending upload counts as stale at the end of time.
    sweepStalePendingAttachments({ attachmentsDir, nowMs: Number.MAX_SAFE_INTEGER });
    const copied = pending[0]!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-files"),
      threadId,
      messageId: MessageId.make("message:guest-files"),
      guestMessageId: message!.id,
      text: "",
      attachments: [copied],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const items = (yield* orchestrator.getThreadSnapshotWindow(threadId, {
      rowLimit: 20,
    })).projection.visibleTurnItems.map((entry) => entry.item);
    const sent = items.find(
      (item) => item.type === "user_message" && item.context?.guest?.guestMessageId === message!.id,
    );
    assert.deepInclude(sent, { attachments: [copied] });
    if (sent?.type !== "user_message") return;
    assert.deepEqual(sent.context?.guest, {
      guestMessageId: message!.id,
      name: "Sam",
      text: "See this",
      shareId,
    });
    // The guest loads the thread's copy from their own row.
    const fromRow = yield* guestShares.attachment(guest, copied.id);
    assert.equal(fromRow.attachment.id, copied.id);

    // Still theirs after their share's message list has trimmed it away.
    for (let index = 0; index < 21; index += 1) {
      yield* guestShares.submit(guest, { shareId, text: `note ${index}` }, []);
      const [waiting] = (yield* waitingMessages).filter((next) => next.status === "pending");
      yield* orchestrator.dispatch({
        type: "thread.guest-message.dismiss",
        commandId: CommandId.make(`dismiss-note-${index}`),
        threadId,
        guestMessageId: waiting!.id,
      });
    }
    assert.isFalse((yield* waitingMessages).some((next) => next.id === message!.id));
    assert.equal((yield* guestShares.attachment(guest, copied.id)).attachment.id, copied.id);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("serves the shared thread's files to its guest, never another thread's", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, guest } = yield* joinedGuest;
    // Another thread's guest attaches a file.
    const other = yield* shareThreadFor(ThreadId.make("thread:other-share"));
    const otherGuest = other.guest;
    yield* guestShares.redeem(otherGuest, { name: "Eve" });
    yield* guestShares.submit(
      otherGuest,
      { shareId: otherGuest, text: "Mine" },
      yield* uploadsOf([png("eve.png")]),
    );
    const { thread: otherThread } = yield* orchestrator.getThreadRecords(
      ThreadId.make("thread:other-share"),
      [],
    );
    const othersFile = otherThread.guestShare!.messages[0]!.attachments![0]!.id;
    assert.isTrue(
      Exit.isSuccess(yield* Effect.exit(guestShares.attachment(otherGuest, othersFile))),
    );

    // The owner sends a message with an image of their own.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "secret.png",
      mimeType: "image/png",
      sizeBytes: PNG.length,
    };
    yield* fileSystem.writeFile(
      resolveAttachmentPath({ attachmentsDir, attachment: ownerImage })!,
      PNG,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-image"),
      threadId,
      messageId: MessageId.make("message:owner-image"),
      text: "My screen",
      attachments: [ownerImage],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    // The guest sees the thread as the owner does, files included.
    assert.equal(
      (yield* guestShares.attachment(guest, ownerImage.id)).attachment.id,
      ownerImage.id,
    );
    for (const id of [othersFile, "pending-missing"]) {
      const error = yield* Effect.flip(guestShares.attachment(guest, id));
      assert.equal(error.reason, "unavailable");
    }
    // Nor with the other share's id on this page.
    assert.equal(
      (yield* Effect.flip(guestShares.submit(guest, { shareId: otherGuest, text: "x" }, [])))
        .reason,
      "stale_page",
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("gives a fork's guest the files on messages the fork shows from its source", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* shareThread;
    const guestShares = yield* GuestShareService.GuestShareService;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = Effect.fn(function* (name: string) {
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make(createAttachmentId(threadId)!),
        name,
        mimeType: "image/png",
        sizeBytes: PNG.length,
      };
      yield* fileSystem.writeFile(
        resolveAttachmentPath({ attachmentsDir, attachment: image })!,
        PNG,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`owner:${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [image],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      return image;
    });
    const inherited = yield* ownerImage("before.png");
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:run-done"),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    const later = yield* ownerImage("after.png");
    const shareId = yield* (yield* makeGuestGateway).create;
    yield* guestShares.create({ threadId: forkId, shareId });
    const guest = GuestShareId.make(shareId);
    yield* guestShares.redeem(guest, { name: "Sam" });

    assert.equal((yield* guestShares.attachment(guest, inherited.id)).attachment.id, inherited.id);
    // The source's messages after the fork point are not part of the fork.
    assert.equal(
      (yield* Effect.flip(guestShares.attachment(guest, later.id))).reason,
      "unavailable",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves an image on the host only when an agent reply the guest sees shows it", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares } = yield* shareThread;
    const runId = yield* ownerRun;
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const shot = `${directory}/my shot.png`;
    const fileUrl = `${directory}/file-url.png`;
    const page = `${directory}/page.png`;
    const fromUser = `${directory}/from-user.png`;
    const unnamed = `${directory}/unnamed.png`;
    const later = `${directory}/later.png`;
    for (const path of [shot, fileUrl, fromUser, unnamed, later]) {
      yield* fileSystem.writeFile(path, PNG);
    }
    yield* fileSystem.writeFileString(page, "<script>alert(1)</script>");
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0];
    const item = (
      id: string,
      ordinal: number,
      fields:
        | { readonly type: "assistant_message"; readonly text: string }
        | { readonly type: "user_message"; readonly text: string },
      target: { readonly threadId: ThreadId; readonly runId: RunId } = { threadId, runId },
    ) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId: target.threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(id),
        threadId: target.threadId,
        runId: target.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        ...(fields.type === "assistant_message"
          ? { ...fields, streaming: false }
          : {
              ...fields,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            }),
      },
    });
    yield* eventSink.write({
      events: [
        item("item:agent-images", 1, {
          type: "assistant_message",
          text: `Done: ![Shot](<${shot}>) ![Other](file://${encodeURI(fileUrl)}) ![Page](${page})`,
        }),
        // A guest's sent message is a user message; it must not open files on the host.
        item("item:guest-image", 2, { type: "user_message", text: `![Mine](${fromUser})` }),
        {
          id: EventId.make("event:run-done"),
          type: "run.updated" as const,
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run!, status: "completed" as const, completedAt: now },
        },
      ],
    });
    // The guest watches a fork, which shows these replies as inherited history.
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId },
      createdBy: "user",
      creationSource: "web",
    });
    const shareId = yield* (yield* makeGuestGateway).create;
    yield* guestShares.create({ threadId: forkId, shareId });
    const guest = GuestShareId.make(shareId);
    yield* guestShares.redeem(guest, { name: "Sam" });

    // The guest's page opens, and its stream sends the replies the fork inherits.
    const sent = yield* Queue.unbounded<GuestStreamEvent>();
    yield* Stream.runForEach(yield* guestShares.stream(guest, browser), (event) =>
      Queue.offer(sent, event),
    ).pipe(Effect.forkScoped);
    const sentItem = Effect.fn(function* (id: string) {
      for (;;) {
        const event = yield* Queue.take(sent);
        if (
          event.type === "thread" &&
          event.item.kind === "event" &&
          event.item.event.type === "turn-item.updated" &&
          event.item.event.payload.id === id
        ) {
          return;
        }
      }
    });

    // The agent shows another screenshot live, then enough rows to push the first reply out of
    // the window, before the page asks for any image.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("fork-message"),
      threadId: forkId,
      messageId: MessageId.make("message:fork"),
      text: "One more",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const forkRun = (yield* orchestrator.getThreadRecords(forkId, ["runs"])).runs.at(-1)!;
    const inFork = { threadId: forkId, runId: forkRun.id };
    yield* eventSink.write({
      events: [
        item(
          "item:later-image",
          1,
          { type: "assistant_message", text: `![Later](${later})` },
          inFork,
        ),
        ...Array.from({ length: 600 }, (_, index) =>
          item(
            `item:filler-${index}`,
            index + 2,
            { type: "assistant_message", text: "Working." },
            inFork,
          ),
        ),
      ],
    });
    yield* sentItem("item:later-image");

    // The page still shows every reply it was sent, so each image loads.
    for (const path of [shot, fileUrl, later]) {
      assert.deepStrictEqual(yield* guestShares.media(guest, path), {
        path,
        mimeType: "image/png",
      });
    }
    for (const path of [page, fromUser, unnamed, `${directory}/missing.png`]) {
      assert.equal((yield* Effect.flip(guestShares.media(guest, path))).reason, "unavailable");
    }

    // A reply edited to drop its image stops allowing it.
    yield* eventSink.write({
      events: [
        {
          ...item("item:later-image", 1, { type: "assistant_message", text: "Gone." }, inFork),
          id: EventId.make("event:later-image-edited"),
        },
      ],
    });
    yield* sentItem("item:later-image");
    assert.equal((yield* Effect.flip(guestShares.media(guest, later))).reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "still serves host images from completed assistant replies when opening a compact deduped stream",
  () =>
    Effect.gen(function* () {
      const { guestShares, guest } = yield* joinedGuest;
      const runId = yield* ownerRun;
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const olderShot = `${directory}/older.png`;
      const shot = `${directory}/deduped.png`;
      yield* fileSystem.writeFile(olderShot, PNG);
      yield* fileSystem.writeFile(shot, PNG);

      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const replyId = MessageId.make("message:deduped-image");
      const replyText = `Here it is: ![Deduped](${shot})`;
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:older-image"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:older-image"),
              ordinal: 1,
              type: "assistant_message" as const,
              messageId: MessageId.make("message:older-image"),
              text: `![Older](${olderShot})`,
              streaming: false,
            },
          },
          ...Array.from({ length: 12 }, (_, index) => ({
            id: EventId.make(`event:dedupe-turn-${index}`),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make(`item:dedupe-turn-${index}`),
              ordinal: index + 2,
              type: "user_message" as const,
              messageId: MessageId.make(`message:dedupe-turn-${index}`),
              text: `Turn ${index}`,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            },
          })),
          {
            id: EventId.make("event:deduped-image-message"),
            type: "message.updated" as const,
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: replyId,
              threadId,
              runId,
              nodeId: null,
              role: "assistant" as const,
              text: replyText,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              createdBy: "agent" as const,
              creationSource: "provider" as const,
            },
          },
          {
            id: EventId.make("event:deduped-image-item"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:deduped-image"),
              ordinal: 14,
              type: "assistant_message" as const,
              messageId: replyId,
              text: replyText,
              streaming: false,
            },
          },
        ],
      });

      const [, opening] = Array.from(
        yield* Stream.runCollect(
          Stream.take(
            yield* guestShares.stream(guest, browser, {
              compactTurnItems: true,
              dedupeBodies: true,
              compactIds: true,
            }),
            2,
          ),
        ),
      );
      if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
        return assert.fail("Expected the thread snapshot second.");
      }
      assert.strictEqual(opening.item.turnItemsOmitLocalVisible, true);
      assert.strictEqual(opening.item.idTable, true);
      assert.strictEqual(opening.item.projection.turnItems.length, 0);
      assert.notInclude(
        opening.item.projection.visibleTurnItems.map((row) => row.sourceItemId),
        TurnItemId.make("item:older-image"),
      );
      const replyRow = opening.item.projection.visibleTurnItems.find(
        (row) => row.sourceItemId === "item:deduped-image",
      );
      if (replyRow?.item.type !== "assistant_message") {
        return assert.fail("Expected the completed assistant reply in the opening snapshot.");
      }
      assert.strictEqual(replyRow.item.text, "");
      assert.strictEqual(replyRow.item.textOmitted, true);

      assert.deepStrictEqual(yield* guestShares.media(guest, shot), {
        path: shot,
        mimeType: "image/png",
      });
      assert.equal((yield* Effect.flip(guestShares.media(guest, olderShot))).reason, "unavailable");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("takes one message at a time from a guest, and none it would refuse", () =>
  Effect.gen(function* () {
    const { guestShares, guest, shareId } = yield* joinedGuest;
    let read = 0;
    const receive = Effect.sync(() => {
      read += 1;
    });
    const take = (bodyBytes = 0) =>
      guestShares.takeMessage(guest, bodyBytes, receive).pipe(
        Effect.as("taken" as const),
        Effect.catch(({ reason }) => Effect.succeed(reason)),
      );
    const arriving = yield* Deferred.make<void>();
    const arrived = yield* Deferred.make<void>();
    const first = yield* guestShares
      .takeMessage(
        guest,
        0,
        Deferred.succeed(arriving, undefined).pipe(Effect.andThen(Deferred.await(arrived))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(arriving);
    assert.equal(yield* take(), "sending");
    yield* Deferred.succeed(arrived, undefined);
    yield* Fiber.join(first);
    assert.equal(yield* take(), "taken");
    assert.equal(yield* take(1024 * MIB), "files_busy");
    assert.equal(read, 1);

    for (let index = 0; index < 3; index += 1) {
      yield* guestShares.submit(guest, { shareId, text: `note ${index}` }, []);
    }
    assert.equal(yield* take(), "busy");
    assert.equal(read, 1);
    // One that got past that together with others leaves no file either.
    const before = yield* storedFiles;
    const files = yield* uploadsOf([png("a.png")]);
    const refused = yield* Effect.flip(guestShares.submit(guest, { shareId, text: "x" }, files));
    assert.equal(refused.reason, "busy");
    assert.deepEqual(yield* storedFiles, before);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("slows a guest that never stops asking down to a page's pace", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* joinedGuest;
    const command = yield* writeItem("item:asked", {
      type: "command_execution",
      status: "completed",
      input: "ls",
      output: "",
    });
    const taken = Effect.fn(function* (
      request: Effect.Effect<unknown, GuestShareService.GuestShareAccessError>,
    ) {
      for (let count = 0; ; count += 1) {
        const reason = yield* request.pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.reason)),
        );
        if (reason === null) continue;
        assert.equal(reason, "too_many_requests");
        return count;
      }
    });
    const message = guestShares.takeMessage(guest, 0, Effect.void);
    const messages = yield* taken(message);
    assert.isTrue(messages >= 20 && messages <= 60, `${messages} messages`);
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* taken(message), 1);
    // Eight browsers coming back at once, with a few commands open in each, fit.
    const reads = yield* taken(guestShares.commandOutput(guest, browser, command));
    assert.isTrue(reads >= 40 && reads <= 80, `${reads} reads`);
    yield* TestClock.adjust("1 second");
    assert.equal(yield* taken(guestShares.stream(guest, browser)), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a browser to a few open streams, whatever the guest's others have", () =>
  Effect.gen(function* () {
    const { guestShares, guest } = yield* joinedGuest;
    const command = yield* writeItem("item:streams", {
      type: "command_execution",
      status: "running",
      input: "vp test",
      output: "",
    });
    /** Runs a stream; done once its first event arrived. */
    const open = Effect.fn(function* <A>(stream: Stream.Stream<A>) {
      const opened = yield* Deferred.make<void>();
      const fiber = yield* stream.pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(opened);
      return fiber;
    });
    const phone = AuthSessionId.make("guest-phone");
    const onPhone = yield* open(yield* guestShares.stream(guest, phone));
    const tabs = [];
    for (let index = 0; index < 5; index += 1) {
      tabs.push(yield* open(yield* guestShares.stream(guest, browser)));
    }
    // A reload may leave its stream behind, so the newest wins, and the page isn't told it ended.
    const replaced = Array.from(yield* Fiber.join(tabs[0]!));
    assert.notInclude(
      replaced.map((event) => event.type),
      "ended",
    );
    for (const fiber of [...tabs.slice(1), onPhone]) assert.isUndefined(fiber.pollUnsafe());

    const commands = [];
    for (let index = 0; index < 16; index += 1) {
      commands.push(yield* open(yield* guestShares.commandOutput(guest, browser, command)));
    }
    const over = yield* Effect.flip(guestShares.commandOutput(guest, browser, command));
    assert.equal(over.reason, "too_many_requests");
    yield* open(yield* guestShares.commandOutput(guest, phone, command));
    yield* Fiber.interrupt(commands[0]!);
    yield* open(yield* guestShares.commandOutput(guest, browser, command));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sees a thread archived while it starts to listen", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(threadId);
    const gateway = yield* makeGuestGateway;
    const shareId = yield* gateway.create;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("open-before-start"),
      threadId,
      shareId: GuestShareId.make(shareId),
      expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
    });
    // The archive lands after the threads were read, and before the events are.
    const reads = yield* Queue.unbounded<void>();
    const archived = Effect.gen(function* () {
      yield* Queue.take(reads);
      yield* Queue.take(reads);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-while-starting"),
        threadId,
      });
    }).pipe(Effect.orDie);
    const late = <A, E>(events: Stream.Stream<A, E>) => Stream.unwrap(Effect.as(archived, events));
    yield* Layer.build(
      GuestShareReconciler.layer.pipe(
        Layer.provide(
          Layer.succeed(
            Orchestrator.OrchestratorV2,
            Orchestrator.OrchestratorV2.of({
              ...orchestrator,
              getGuestShares: orchestrator.getGuestShares.pipe(
                Effect.tap(() => Queue.offer(reads, undefined)),
              ),
              streamDomainEvents: late(orchestrator.streamDomainEvents),
              streamDomainEventsFrom: (sequence) =>
                late(orchestrator.streamDomainEventsFrom(sequence)),
            }),
          ),
        ),
      ),
    );
    assert.deepEqual(yield* nextRemoval(gateway), { type: "revokeGuest", shareId });
  }).pipe(Effect.scoped, Effect.provide(layerWithoutReconciler)),
);

import "./GuestShareService.vm.testkit.ts";
export { browser, instanceId, layerTest, ownerRun, PNG, threadId };
