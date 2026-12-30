// The guests f10-gateway has, in memory only. The gateway makes a guest's link, pairs its browsers
// and enforces both; Node says which thread a guest sees and can only take a guest away.
import type { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  GatewayLinkClosedError,
  type NarrowingError,
  type SendNarrowing,
} from "./GatewaySessions.ts";
import type { GatewayGuest } from "./linkFrames.ts";

export class GatewayGuests extends Context.Service<
  GatewayGuests,
  {
    /**
     * Every guest as the gateway last listed them; undefined until it did, which is never without a
     * gateway. A guest that is missing has ended. One may stay listed for a moment after
     * `expiresAt`, so readers check that themselves.
     */
    readonly guests: SubscriptionRef.SubscriptionRef<ReadonlyArray<GatewayGuest> | undefined>;
    /** Takes away the link and every browser. The gateway lists its guests again first. */
    readonly revoke: (shareId: RtcGuestShareId) => Effect.Effect<void, NarrowingError>;
    /** Closes the link only: browsers that joined stay. */
    readonly revokeLink: (shareId: RtcGuestShareId) => Effect.Effect<void, NarrowingError>;
    /** The running link carries revocations until the scope closes. */
    readonly attach: (send: SendNarrowing) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/gateway/GatewayGuests") {}

const make = Effect.gen(function* () {
  const guests = yield* SubscriptionRef.make<ReadonlyArray<GatewayGuest> | undefined>(undefined);
  let send: SendNarrowing = () => Effect.fail(new GatewayLinkClosedError({}));

  const revoke = Effect.fn("GatewayGuests.revoke")((shareId: RtcGuestShareId) =>
    send({ type: "revokeGuest", shareId }),
  );
  const revokeLink = Effect.fn("GatewayGuests.revokeLink")((shareId: RtcGuestShareId) =>
    send({ type: "revokeGuestLink", shareId }),
  );
  const attach = Effect.fn("GatewayGuests.attach")((sender: SendNarrowing) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        send = sender;
      }),
      () =>
        Effect.sync(() => {
          if (send === sender) send = () => Effect.fail(new GatewayLinkClosedError({}));
        }),
    ),
  );

  return GatewayGuests.of({ guests, revoke, revokeLink, attach });
});

export const layer = Layer.effect(GatewayGuests, make);
