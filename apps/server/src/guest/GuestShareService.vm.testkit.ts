import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestShareId,
  GuestStreamEvent,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeGuestGateway } from "../gateway/GatewayGuests.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as GuestShareService from "./GuestShareService.ts";
import { instanceId, layerTest, ownerRun, PNG, threadId } from "./GuestShareService.test.ts";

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
      yield* Stream.runDrain(Stream.take(yield* guestShares.stream(guest), 2));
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
    const events = yield* guestShares.stream(guest);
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
