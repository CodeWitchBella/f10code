import { RtcPeer } from "@t3tools/client-runtime/rtc";
import {
  connectGuest,
  type GuestConnection,
  type GuestLink,
  joinGuestLink,
  RtcDialError,
} from "@t3tools/client-runtime/rtc/guest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type { GuestAccess } from "./guestKeyStore";

/** How a guest link reaches its environment. Both reject with an `RtcDialError`. */
export interface GuestTransport {
  readonly join: (link: GuestLink) => Promise<Pick<GuestAccess, "environmentId" | "pins" | "keys">>;
  readonly connect: (
    access: GuestAccess,
    saveStun: (stun: string | undefined) => Promise<void>,
  ) => Promise<GuestConnection>;
}

async function run<A>(
  effect: Effect.Effect<A, RtcDialError, RtcPeer.RtcPeerFactory | HttpClient.HttpClient>,
): Promise<A> {
  const peerConnection = RtcPeer.w3cPeerConnection();
  if (Option.isNone(peerConnection)) throw new RtcDialError({ reason: "unsupported" });
  const exit = await Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(Layer.merge(RtcPeer.layerW3c(peerConnection.value), FetchHttpClient.layer)),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

export const guestTransport: GuestTransport = {
  join: (link) => run(joinGuestLink(link)),
  connect: (access, saveStun) =>
    run(connectGuest({ ...access, saveStun: (stun) => Effect.promise(() => saveStun(stun)) })),
};
