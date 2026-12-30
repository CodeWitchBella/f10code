import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { GatewayGuests } from "./GatewayGuests.ts";
import type { Narrowing } from "./GatewaySessions.ts";
import type { GatewayGuest } from "./linkFrames.ts";

export const GUEST_TTL_MS = 24 * 60 * 60 * 1000;

let made = 0;

/** A gateway at the other end of `GatewayGuests`: it lists its guests and drops the revoked ones. */
export const makeGuestGateway = Effect.gen(function* () {
  const { guests, attach } = yield* GatewayGuests;
  /** What Node revoked, in order. */
  const revocations = yield* Queue.unbounded<Narrowing>();

  const update = (change: (listed: ReadonlyArray<GatewayGuest>) => ReadonlyArray<GatewayGuest>) =>
    SubscriptionRef.update(guests, (listed) => change(listed ?? []));
  const drop = (shareId: string) =>
    update((listed) => listed.filter((guest) => guest.shareId !== shareId));
  const closeLink = (shareId: string) =>
    update((listed) =>
      listed.map((guest) => (guest.shareId === shareId ? { ...guest, linkOpen: false } : guest)),
    );

  yield* attach((narrowing) =>
    Effect.gen(function* () {
      if (narrowing.type === "revokeGuest") yield* drop(narrowing.shareId);
      if (narrowing.type === "revokeGuestLink") yield* closeLink(narrowing.shareId);
      yield* Queue.offer(revocations, narrowing);
    }),
  );

  const makeGuest = Effect.gen(function* () {
    made += 1;
    return {
      shareId: RtcGuestShareId.make(`guest-${made}-`.padEnd(22, "A")),
      linkOpen: true,
      expiresAt: (yield* Clock.currentTimeMillis) + GUEST_TTL_MS,
    } satisfies GatewayGuest;
  });
  const add = (guest: GatewayGuest) => update((listed) => [...listed, guest]);

  return {
    revocations,
    update,
    drop,
    closeLink,
    makeGuest,
    add,
    /** `guest.create`, as GUESTS tells Node of it. */
    create: Effect.gen(function* () {
      const guest = yield* makeGuest;
      yield* add(guest);
      return guest.shareId;
    }),
  };
});
