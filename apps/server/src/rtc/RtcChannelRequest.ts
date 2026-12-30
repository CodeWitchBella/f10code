import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/** Where an upgraded socket's outgoing bytes wait: Node's TCP socket, or an RTC request stream. */
export interface UpgradeTransport {
  /** Bytes written but not yet handed on. */
  readonly buffered: () => number;
  /** Completes once at most `bytes` are buffered, or the transport closed. */
  readonly drained: (bytes: number) => Effect.Effect<void>;
  /** Drops the connection without a close handshake. */
  readonly destroy: () => void;
}

/**
 * Set while a route runs for a request that arrived on an RTC peer's "http" channel. The session
 * is the channel's, with its grant re-read for this request; `EnvironmentAuth` answers with it
 * before looking at any credential. Such a request has no Node socket, so routes that read one
 * use `upgradeTransport`.
 */
export class RtcChannelRequest extends Context.Reference<
  { readonly session: AuthenticatedSession; readonly transport: UpgradeTransport } | undefined
>("t3/rtc/RtcChannelRequest", { defaultValue: () => undefined }) {}

/** The transport under an upgrade request, from the RTC stream or Node's socket. */
export const upgradeTransport = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const channel = yield* RtcChannelRequest;
  if (channel !== undefined) return channel.transport;
  const socket = NodeHttpServerRequest.toIncomingMessage(request).socket;
  return {
    buffered: () => socket.writableLength,
    drained: (bytes) =>
      Effect.callback<void>((resume) => {
        if (socket.writableLength <= bytes || socket.destroyed) return resume(Effect.void);
        const stopWaiting = () => socket.off("drain", done).off("close", done);
        const done = () => {
          stopWaiting();
          resume(Effect.void);
        };
        socket.on("drain", done).on("close", done);
        return Effect.sync(stopWaiting);
      }),
    destroy: () => socket.destroy(),
  } satisfies UpgradeTransport;
});
