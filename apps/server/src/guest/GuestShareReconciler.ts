// Keeps two records of a guest alike: f10-gateway's, which lets its browsers in, and the thread's,
// which says what they see. Either process may stop between the two halves of a change, so nothing
// here depends on having seen the change: every pass compares what both hold now.
import { CommandId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as GatewayGuests from "../gateway/GatewayGuests.ts";
import type { GatewayGuest } from "../gateway/linkFrames.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";

/** A client creates the guest on the gateway first, and its two answers race here. */
const LISTED_WITHIN = Duration.seconds(5);
/**
 * How long the gateway may have a guest no thread has: the client that made it is about to say
 * which thread, or never will.
 */
const UNCLAIMED_FOR_MS = 60_000;
/**
 * How long a removed guest keeps its connections, which open nothing any more. The gateway cuts
 * them without a word, so its browsers get to read that the link ended first.
 */
const GOODBYE_MS = 1_000;
const RETRY_AFTER_MS = 30_000;

export type ClaimRefusal = "link_unavailable" | "link_used";

export class GuestShareReconciler extends Context.Service<
  GuestShareReconciler,
  {
    /**
     * Runs `use` with a guest of the gateway that no thread has or had. If its share is on no
     * thread afterwards, the gateway drops the guest.
     */
    readonly withUnclaimedGuest: <A, E, R>(
      shareId: RtcGuestShareId,
      use: (guest: GatewayGuest) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ClaimRefusal, R>;
  }
>()("t3/guest/GuestShareReconciler") {}

const changesShares = (event: OrchestrationV2DomainEvent) =>
  event.type === "thread.guest-share-updated" ||
  event.type === "thread.archived" ||
  event.type === "thread.deleted";

const make = Effect.gen(function* () {
  const gateway = yield* GatewayGuests.GatewayGuests;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const random = yield* SecureRandom.SecureRandom;
  const wake = yield* Queue.sliding<void>(1);

  /** Every share a thread has or had, or a create took, since this process started. */
  const claimed = new Set<string>();
  const claiming = new Set<string>();
  /** When the gateway's unclaimed guests were first seen here. */
  const unclaimedSince = new Map<string, number>();

  const commandId = (label: string) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => CommandId.make(`server:guest-share:${label}:${uuid}`)),
      Effect.orDie,
    );

  const logged = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bring a guest link in line with f10-gateway", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

  /** One comparison. Returns when to look again without being woken. */
  const reconcile = Effect.fn("GuestShareReconciler.reconcile")(function* () {
    // Read in this order: a share claimed meanwhile is then never seen as ended on either side.
    const settled = new Set([...claimed].filter((id) => !claiming.has(id)));
    const shares = yield* orchestrator.getGuestShares;
    const guests = yield* SubscriptionRef.get(gateway.guests);
    const now = yield* Clock.currentTimeMillis;

    const guestsById = new Map(guests?.map((guest) => [guest.shareId as string, guest]));
    const sharesById = new Map(shares.map((share) => [share.shareId as string, share]));
    const actions: Array<Effect.Effect<boolean>> = [];
    let due = Infinity;

    for (const share of shares) {
      claimed.add(share.shareId);
      const dispatch = (
        type:
          | "thread.guest-share.close"
          | "thread.guest-share.close-link"
          | "thread.guest-share.expire",
      ) =>
        actions.push(
          logged(
            Effect.flatMap(commandId("reconcile"), (id) =>
              orchestrator.dispatch({
                type,
                commandId: id,
                threadId: share.threadId,
                shareId: share.shareId,
              }),
            ),
          ),
        );
      // Known here without the gateway, which may list the guest for another minute or be away.
      if (now >= share.expiresAt) {
        if (share.linkOpen || !share.waiting) dispatch("thread.guest-share.expire");
        continue;
      }
      due = Math.min(due, share.expiresAt);
      if (guests === undefined) continue;
      const guest = guestsById.get(share.shareId);
      if (guest === undefined) {
        dispatch("thread.guest-share.close");
      } else if (!guest.linkOpen && share.linkOpen) {
        dispatch("thread.guest-share.close-link");
      } else if (guest.linkOpen && !share.linkOpen) {
        actions.push(logged(gateway.revokeLink(guest.shareId)));
      }
    }

    for (const id of unclaimedSince.keys()) if (!guestsById.has(id)) unclaimedSince.delete(id);
    for (const { shareId, expiresAt } of guests ?? []) {
      if (sharesById.has(shareId) || claiming.has(shareId) || now >= expiresAt) {
        unclaimedSince.delete(shareId);
        continue;
      }
      const since = unclaimedSince.get(shareId) ?? now;
      unclaimedSince.set(shareId, since);
      const until = since + (settled.has(shareId) ? GOODBYE_MS : UNCLAIMED_FOR_MS);
      if (now >= until) actions.push(logged(gateway.revoke(shareId)));
      else due = Math.min(due, until);
    }

    const results = yield* Effect.all(actions, { concurrency: "unbounded" });
    return results.includes(false) ? Math.min(due, now + RETRY_AFTER_MS) : due;
  });

  const listen = <E>(changes: Stream.Stream<unknown, E>) =>
    forkParked(
      Stream.runForEach(changes, () => Queue.offer(wake, undefined)).pipe(
        // oxlint-disable-next-line t3code/no-unbounded-retry -- Deaf, it would leave a removed guest in; a retry only reads the event log again
        Effect.retry(Schedule.spaced("1 second")),
      ),
    );
  yield* listen(SubscriptionRef.changes(gateway.guests));
  // Woken again once the place to read from is known: a change before it is in the threads by then,
  // and one after it is in the stream.
  yield* listen(
    Stream.unwrap(
      eventSink.latestSequence().pipe(
        Effect.tap(() => Queue.offer(wake, undefined)),
        Effect.map((sequence) => orchestrator.streamDomainEventsFrom(sequence)),
      ),
    ).pipe(Stream.filter(changesShares)),
  );
  yield* forkParked(
    Effect.gen(function* () {
      while (true) {
        const due = yield* reconcile().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read the guest links", { cause }).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map((now) => now + RETRY_AFTER_MS),
            ),
          ),
        );
        const woken = Queue.take(wake);
        yield* due === Infinity
          ? woken
          : woken.pipe(Effect.timeoutOption(Math.max(0, due - (yield* Clock.currentTimeMillis))));
      }
    }),
  );

  const claim = Effect.fn("GuestShareReconciler.claim")(function* (shareId: RtcGuestShareId) {
    const listed = yield* SubscriptionRef.changes(gateway.guests).pipe(
      Stream.map((guests) => guests?.find((guest) => guest.shareId === shareId)),
      Stream.filter((guest) => guest !== undefined),
      Stream.runHead,
      Effect.timeoutOption(LISTED_WITHIN),
      Effect.map(Option.flatten),
    );
    if (
      Option.isNone(listed) ||
      !listed.value.linkOpen ||
      listed.value.expiresAt <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* Effect.fail("link_unavailable" as const);
    }
    // A thread may have had it from before this process started.
    const threadId = yield* orchestrator
      .findGuestShareThreadId(GuestShareId.make(shareId))
      .pipe(Effect.mapError(() => "link_unavailable" as const));
    if (threadId !== null) return yield* Effect.fail("link_used" as const);
    return listed.value;
  });

  const withUnclaimedGuest = Effect.fn("GuestShareReconciler.withUnclaimedGuest")(
    <A, E, R>(shareId: RtcGuestShareId, use: (guest: GatewayGuest) => Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (claimed.has(shareId)) return Effect.fail("link_used" as const);
          claimed.add(shareId);
          claiming.add(shareId);
          return Effect.void;
        }),
        () => Effect.flatMap(claim(shareId), use),
        () =>
          Effect.suspend(() => {
            claiming.delete(shareId);
            return Queue.offer(wake, undefined);
          }),
      ),
  );

  return GuestShareReconciler.of({ withUnclaimedGuest });
});

export const layer = Layer.effect(GuestShareReconciler, make);
