// Framing for HTTP on an RTC peer's "http" channel: one frame per binary message,
// `u8 type | u32 BE stream | payload`. The rules both ends follow (stream ids, credit, what resets
// a stream and what closes the channel) are in docs/internals/05_remote.md, "HTTP channel".
import {
  RtcHttpRequestHead,
  type RtcHttpResetCode,
  RtcHttpResponseHead,
} from "@t3tools/contracts/rtc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Client to server, opens a stream: JSON RtcHttpRequestHead, at most MAX_REQUEST_HEAD_BYTES. */
const FRAME_REQ = 1;
/** Body bytes, at most MAX_DATA_BYTES; in WebSocket mode `u8 flags` (WS_FLAG_*) first. */
const FRAME_DATA = 2;
/** The sender's half is done; in WebSocket mode it closes, with `u16 code | reason` (encodeWsClose). */
const FRAME_END = 3;
/** Server to client, before its DATA: JSON RtcHttpResponseHead. */
const FRAME_RES = 4;
/** u32: that many more DATA payload bytes may be sent on the stream. */
const FRAME_CREDIT = 5;
/** u8 RtcHttpResetCode (1-based, in RESET_CODES order): ends the stream both ways. */
const FRAME_RESET = 6;

const FRAME_HEADER_BYTES = 5;
/** Any frame, header included: a peer's default SCTP max-message-size (RFC 8841) is 64 KiB. */
const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_DATA_BYTES = MAX_FRAME_BYTES - FRAME_HEADER_BYTES;
export const MAX_REQUEST_HEAD_BYTES = 16 * 1024;
/** Credit each side starts with, per stream and direction. */
export const INITIAL_CREDIT = 256 * 1024;
/** Per channel, requests and WebSockets together; the server resets a REQ over it `refused`. */
export const MAX_OPEN_STREAMS = 128;
/** The same for a guest's channel: a page's thread, a few running commands, and files beside them. */
export const MAX_OPEN_GUEST_STREAMS = 16;
/** Above this the next frame to send waits: "rpc" shares the association and must not queue far behind. */
export const SEND_WINDOW_BYTES = 256 * 1024;

export const WS_FLAG_TEXT = 1;
/** The message continues in the stream's next DATA. */
export const WS_FLAG_MORE = 2;
/** A client's WebSocket message, reassembled by the server. */
export const MAX_WS_MESSAGE_BYTES = 1024 * 1024;
/**
 * Messages a route sent on an upgraded socket that the client hasn't taken; also the largest
 * message a client accepts. Effect's WebSocket writer never waits, so this bounds it.
 */
export const MAX_WS_OUTBOX_BYTES = 8 * 1024 * 1024;
/** The same across a channel's WebSocket streams; past it the server resets the fullest one. */
export const MAX_WS_CHANNEL_OUTBOX_BYTES = 64 * 1024 * 1024;

/** Wire order is the code: index 0 is u8 1. */
const RESET_CODES: ReadonlyArray<RtcHttpResetCode> = [
  "cancel",
  "refused",
  "too_large",
  "timeout",
  "protocol",
  "internal",
];

export type HttpChannelFrame =
  | { readonly type: "req"; readonly stream: number; readonly head: RtcHttpRequestHead }
  | { readonly type: "data"; readonly stream: number; readonly data: Uint8Array }
  | { readonly type: "end"; readonly stream: number; readonly data: Uint8Array }
  | { readonly type: "res"; readonly stream: number; readonly head: RtcHttpResponseHead }
  | { readonly type: "credit"; readonly stream: number; readonly bytes: number }
  | { readonly type: "reset"; readonly stream: number; readonly code: RtcHttpResetCode };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const decodeRequestHead = Schema.decodeUnknownOption(Schema.fromJsonString(RtcHttpRequestHead));
const decodeResponseHead = Schema.decodeUnknownOption(Schema.fromJsonString(RtcHttpResponseHead));

const frame = (type: number, stream: number, payloadBytes: number) => {
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + payloadBytes);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, type);
  view.setUint32(1, stream);
  return { bytes, view };
};

const withPayload = (type: number, stream: number, payload: Uint8Array) => {
  const { bytes } = frame(type, stream, payload.byteLength);
  bytes.set(payload, FRAME_HEADER_BYTES);
  return bytes;
};

export const encodeRequest = (stream: number, head: RtcHttpRequestHead) =>
  withPayload(FRAME_REQ, stream, encoder.encode(JSON.stringify(head)));

export const encodeResponse = (stream: number, head: RtcHttpResponseHead) =>
  withPayload(FRAME_RES, stream, encoder.encode(JSON.stringify(head)));

/** A larger frame is malformed to the peer, which closes the channel. */
export const fitsFrame = (bytes: Uint8Array) => bytes.byteLength <= MAX_FRAME_BYTES;

/** `data` must be at most MAX_DATA_BYTES. */
export const encodeData = (stream: number, data: Uint8Array) =>
  withPayload(FRAME_DATA, stream, data);

export const encodeEnd = (stream: number, payload: Uint8Array = new Uint8Array(0)) =>
  withPayload(FRAME_END, stream, payload);

export const encodeCredit = (stream: number, bytes: number) => {
  const { bytes: out, view } = frame(FRAME_CREDIT, stream, 4);
  view.setUint32(FRAME_HEADER_BYTES, bytes);
  return out;
};

export const encodeReset = (stream: number, code: RtcHttpResetCode) => {
  const { bytes } = frame(FRAME_RESET, stream, 1);
  bytes[FRAME_HEADER_BYTES] = RESET_CODES.indexOf(code) + 1;
  return bytes;
};

/** One WebSocket-mode DATA payload: flags, then (part of) a message. */
export const encodeWsData = (stream: number, text: boolean, more: boolean, chunk: Uint8Array) => {
  const { bytes } = frame(FRAME_DATA, stream, 1 + chunk.byteLength);
  bytes[FRAME_HEADER_BYTES] = (text ? WS_FLAG_TEXT : 0) | (more ? WS_FLAG_MORE : 0);
  bytes.set(chunk, FRAME_HEADER_BYTES + 1);
  return bytes;
};

/** A WebSocket-mode END payload; the reason is cut to 123 bytes on a character boundary. */
export const encodeWsClose = (code: number, reason = "") => {
  let text = encoder.encode(reason);
  if (text.byteLength > 123) {
    let cut = 123;
    while (cut > 0 && (text[cut]! & 0xc0) === 0x80) cut -= 1;
    text = text.subarray(0, cut);
  }
  const out = new Uint8Array(2 + text.byteLength);
  new DataView(out.buffer).setUint16(0, code);
  out.set(text, 2);
  return out;
};

export const decodeWsClose = (
  payload: Uint8Array,
): { readonly code: number; readonly reason: string } | undefined => {
  if (payload.byteLength === 0) return { code: 1005, reason: "" };
  if (payload.byteLength < 2 || payload.byteLength > 125) return undefined;
  const code = new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0);
  try {
    return { code, reason: decoder.decode(payload.subarray(2)) };
  } catch {
    return undefined;
  }
};

/** Undefined for a malformed frame. `data` views `bytes`, which must not be reused. */
export const decodeFrame = (bytes: Uint8Array): HttpChannelFrame | undefined => {
  if (bytes.byteLength < FRAME_HEADER_BYTES) return undefined;
  if (bytes.byteLength > MAX_FRAME_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stream = view.getUint32(1);
  if (stream === 0) return undefined;
  const payload = bytes.subarray(FRAME_HEADER_BYTES);
  switch (view.getUint8(0)) {
    case FRAME_REQ: {
      if (payload.byteLength > MAX_REQUEST_HEAD_BYTES) return undefined;
      const head = decodeJson(payload, decodeRequestHead);
      return head === undefined ? undefined : { type: "req", stream, head };
    }
    case FRAME_DATA:
      return { type: "data", stream, data: payload };
    case FRAME_END:
      return { type: "end", stream, data: payload };
    case FRAME_RES: {
      const head = decodeJson(payload, decodeResponseHead);
      return head === undefined ? undefined : { type: "res", stream, head };
    }
    case FRAME_CREDIT:
      return payload.byteLength === 4
        ? { type: "credit", stream, bytes: view.getUint32(FRAME_HEADER_BYTES) }
        : undefined;
    case FRAME_RESET: {
      const code = payload.byteLength === 1 ? RESET_CODES[payload[0]! - 1] : undefined;
      return code === undefined ? undefined : { type: "reset", stream, code };
    }
    default:
      return undefined;
  }
};

const decodeJson = <A>(
  payload: Uint8Array,
  decode: (input: unknown) => Option.Option<A>,
): A | undefined => {
  let text: string;
  try {
    text = decoder.decode(payload);
  } catch {
    return undefined;
  }
  return Option.getOrUndefined(decode(text));
};
