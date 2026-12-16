import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

/**
 * Serves an RTC peer's "http" channel as the session the peer was authorized as. It runs in the
 * peer's scope, which closes the channel with the peer (revoke, idle, sidecar death). The `/ws`
 * layer provides `RtcHttpServer`'s; without one the channel is refused, which leaves "rpc" up.
 */
export class RtcHttpChannel extends Context.Reference<{
  readonly serve: (
    channel: DataChannelLike,
    session: EnvironmentAuth.AuthenticatedSession,
  ) => Effect.Effect<void, never, Scope.Scope>;
}>("t3/rtc/RtcHttpChannel", {
  defaultValue: () => ({ serve: (channel) => Effect.sync(() => channel.close()) }),
}) {}
