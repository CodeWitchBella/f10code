import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
} from "@t3tools/contracts/environment";
import type { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Socket from "effect/socket/Socket";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/** The `/ws` query parameters the route reads. Anything else a client sends is dropped. */
const WS_QUERY_PARAMS = [
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  "clientSurface",
  "clientAppVersion",
  "clientDeviceType",
  "clientOs",
  "clientOsMajorVersion",
  "clientWebDeployment",
  "clientBrowser",
  "clientDeviceModel",
  "clientDevice",
  "connectionMethod",
] as const;

/**
 * The session each "rpc" channel's request runs as. Keyed on the request object, so nothing a
 * listener receives can be in here. Unlike `RtcChannelRequest` it isn't in the fiber's context:
 * RPC handlers start work that outlives the call, which must not inherit a device's session.
 */
const rtcWsSessions = new WeakMap<HttpServerRequest.HttpServerRequest, AuthenticatedSession>();

/** The session `/ws` serves this request as; undefined unless it is an RTC "rpc" channel's. */
export const rtcWsSession = (request: HttpServerRequest.HttpServerRequest) =>
  rtcWsSessions.get(request);

/** Whether `/ws` is serving an RTC "rpc" channel. Unforgeable: no header or host says so. */
export const isRtcWsRequest = (request: HttpServerRequest.HttpServerRequest) =>
  rtcWsSessions.has(request);

/** What `/ws` would have received, with only the parameters it reads and the channel as socket. */
export const rtcWsRequest = (
  query: string,
  socket: DataChannelWebSocket,
  session: AuthenticatedSession,
) => {
  const offered = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const name of WS_QUERY_PARAMS) {
    const value = offered.get(name);
    if (value !== null) kept.set(name, value);
  }
  // Never a loopback name, also as Host: `toURL` falls back to `localhost` without one.
  const request = HttpServerRequest.fromWeb(
    new Request(`http://rtc.invalid/ws?${kept}`, { headers: { host: "rtc.invalid" } }),
  );
  const upgrade = Socket.fromWebSocket(
    Effect.acquireRelease(Effect.succeed(socket as unknown as globalThis.WebSocket), (ws) =>
      Effect.sync(() => ws.close()),
    ),
    { disableReconnects: true },
  );
  const rtcRequest = Object.create(request, { upgrade: { value: upgrade } }) as typeof request;
  rtcWsSessions.set(rtcRequest, session);
  return rtcRequest;
};
