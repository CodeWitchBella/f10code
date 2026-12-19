import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
} from "@t3tools/contracts";
import type { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";
import * as Socket from "effect/socket/Socket";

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

const rtcWsRequests = new WeakSet<HttpServerRequest.HttpServerRequest>();

/** Whether `/ws` is serving an RTC "rpc" channel. Unforgeable: no header or host says so. */
export const isRtcWsRequest = (request: HttpServerRequest.HttpServerRequest) =>
  rtcWsRequests.has(request);

/** What `/ws` would have received, with only the parameters it reads and the channel as socket. */
export const rtcWsRequest = (query: string, socket: DataChannelWebSocket) => {
  const offered = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const name of WS_QUERY_PARAMS) {
    const value = offered.get(name);
    if (value !== null) kept.set(name, value);
  }
  const request = HttpServerRequest.fromWeb(new Request(`http://rtc.invalid/ws?${kept}`));
  const upgrade = Socket.fromWebSocket(
    Effect.acquireRelease(Effect.succeed(socket as unknown as globalThis.WebSocket), (ws) =>
      Effect.sync(() => ws.close()),
    ),
    { disableReconnects: true },
  );
  const rtcRequest = Object.create(request, { upgrade: { value: upgrade } }) as typeof request;
  rtcWsRequests.add(rtcRequest);
  return rtcRequest;
};
