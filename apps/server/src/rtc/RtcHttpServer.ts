// Serves HTTP on an RTC peer's "http" channel: each request stream (framing and rules in
// @t3tools/shared/rtc/httpChannelFrames) runs through the server's own router in-process, as the
// channel's session. Never a loopback hop: that would make every channel request look local.
import { GUEST_ROUTE_PREFIX } from "@t3tools/contracts/guestShare";
import type { RtcHttpRequestHead, RtcHttpResetCode } from "@t3tools/contracts/rtc";
import { isEpubReaderPath } from "@t3tools/shared/filePreview";
import { type DataChannelLike, QUEUED_ENTRY_COST } from "@t3tools/shared/rtc/dataChannelSocket";
import { Fifo } from "@t3tools/shared/rtc/fifo";
import {
  decodeFrame,
  decodeWsClose,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeReset,
  encodeResponse,
  fitsFrame,
  encodeWsClose,
  encodeWsData,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  MAX_OPEN_GUEST_STREAMS,
  MAX_OPEN_STREAMS,
  MAX_WS_CHANNEL_OUTBOX_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_OUTBOX_BYTES,
  SEND_WINDOW_BYTES,
  WS_FLAG_MORE,
  WS_FLAG_TEXT,
} from "@t3tools/shared/rtc/httpChannelFrames";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { RtcChannelRequest, type UpgradeTransport } from "./RtcChannelRequest.ts";
import { RtcHttpChannel } from "./RtcHttpChannel.ts";

/**
 * Never a loopback name: hostname checks must not treat a channel request as local. Also sent as
 * Host, since `toURL` falls back to `localhost` without one.
 */
const CHANNEL_ORIGIN = "http://rtc.invalid";
/** Below the send window, so a stream waiting on it resumes with room for a few frames. */
const LOW_WATER_BYTES = SEND_WINDOW_BYTES / 2;
/**
 * A request body that stops arriving while it has credit, or a guest's response of which nothing
 * could be sent; Node's server timeouts don't apply.
 */
const STALL_TIMEOUT = Duration.seconds(60);
const STALL_SWEEP = Duration.seconds(5);
/** No client grants more; a larger total is a broken or hostile peer. */
const MAX_SEND_CREDIT = 2 ** 31;
/** Credit is granted back once this much is consumed, not per DATA frame. */
const CREDIT_BATCH_BYTES = INITIAL_CREDIT / 2;
/** What a guest may leave unread on a channel, beside its largest response. */
const MAX_GUEST_CHANNEL_OUTBOX_BYTES = 4 * 1024 * 1024;
/** Parts of one unfinished message. A client sends up to 64 KiB in each, so it needs far fewer. */
const MAX_WS_PARTS = 8 * 1024;

// First-party routes only. Credential-minting routes (/oauth/*, /api/auth/browser-session,
// /api/auth/websocket-ticket*, /api/auth/pairing-token: f10-auth grants, Node never does), outside
// callers (MCP, guests, peer links, webhooks), browser traces and the static app are never
// reachable, except the EPUB reader mobile opens in a grant.
const ALLOWED_PATHS = new Set([
  "/api/auth/session",
  "/api/auth/clients/revoke",
  "/api/auth/clients/revoke-others",
  "/api/projects",
  "/api/preview/tunnel",
  "/ws/voice",
]);
const ALLOWED_PREFIXES = [
  "/api/orchestration/",
  "/api/projects/",
  "/api/pull-requests/",
  "/api/voice/",
  "/api/assets/",
  "/api/attachments/upload/",
  "/api/preview-stream/",
  "/api/device-hub/",
];
/** An OAuth redirect target for a browser tab, not the app. */
const BLOCKED_PATHS = new Set(["/api/voice/cloud/openrouter/callback"]);

/** Request headers that reach routes. Credentials, forwarding and connection headers never do. */
const FORWARDED_HEADERS = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-length",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "range",
  "user-agent",
]);
const DROPPED_QUERY = ["wsTicket", "dpop"];
/** Never sent to the page: no ambient credential crosses the channel, and framing is ours. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);

/** Whether a channel request may reach `pathname` (already normalized by URL parsing). */
const isChannelRoute = (pathname: string, guest: boolean) => {
  // The router collapses repeated slashes and may decode an escaped one; a path that relies on
  // either could match a route other than the one checked here.
  if (pathname.includes("//") || /%(2f|5c)/i.test(pathname)) return false;
  // Checked as the router matches: cut at `;`, decoded, one trailing slash ignored, any case.
  let path = pathname.split(";", 1)[0]!;
  try {
    path = decodeURI(path);
  } catch {
    return false;
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  path = path.toLowerCase();
  // Nobody else reaches these: a device has no share to be the guest of.
  if (guest) return path.startsWith(`${GUEST_ROUTE_PREFIX}/`);
  if (BLOCKED_PATHS.has(path)) return false;
  return (
    ALLOWED_PATHS.has(path) ||
    ALLOWED_PREFIXES.some((p) => path.startsWith(p)) ||
    isEpubReaderPath(path)
  );
};

/** The URL and headers a request head reaches the router with, or undefined when it may not. */
const channelRequestTarget = (head: RtcHttpRequestHead, guest: boolean) => {
  // No guest route takes a WebSocket.
  if (guest && head.ws === true) return undefined;
  let url: URL;
  try {
    url = new URL(head.p, CHANNEL_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.origin !== CHANNEL_ORIGIN || !isChannelRoute(url.pathname, guest)) return undefined;
  for (const name of DROPPED_QUERY) url.searchParams.delete(name);
  const headers = new Headers();
  for (const [name, value] of head.h) {
    const lower = name.toLowerCase();
    if (FORWARDED_HEADERS.has(lower) || lower.startsWith("x-t3-")) headers.append(lower, value);
  }
  headers.set("host", url.host);
  if (head.ws === true) {
    headers.set("upgrade", "websocket");
    headers.set("connection", "Upgrade");
  }
  return { url, headers };
};

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

type Listener = (event: unknown) => void;

/** Smaller body pieces are merged into buffers of this size. */
const BODY_BUFFER_BYTES = 16 * 1024;

/**
 * A request body the route hasn't read. A client may send its whole window in one-byte frames, and
 * a frame kept as it came takes hundreds of bytes, so small ones are merged.
 */
class BodyQueue {
  private readonly pieces = new Fifo<Uint8Array>();
  /** The newest bytes, after all of `pieces`. */
  private tail: Uint8Array | undefined;
  private tailBytes = 0;

  push(data: Uint8Array) {
    if (this.tail === undefined || this.tailBytes + data.byteLength > BODY_BUFFER_BYTES) {
      const full = this.takeTail();
      if (full !== undefined) this.pieces.push(full);
      if (data.byteLength > BODY_BUFFER_BYTES / 2) return this.pieces.push(data);
      this.tail = new Uint8Array(BODY_BUFFER_BYTES);
    }
    this.tail.set(data, this.tailBytes);
    this.tailBytes += data.byteLength;
  }

  shift(): Uint8Array | undefined {
    return this.pieces.shift() ?? this.takeTail();
  }

  /** Copied, so a route that keeps a small piece doesn't keep the whole buffer. */
  private takeTail() {
    const piece = this.tail?.slice(0, this.tailBytes);
    this.tail = undefined;
    this.tailBytes = 0;
    return piece;
  }

  clear() {
    this.pieces.clear();
    this.takeTail();
  }
}

/** One queued piece of outgoing body or WebSocket message, cut into DATA frames by credit. */
interface Outgoing {
  readonly data: Uint8Array;
  offset: number;
  /** Set in WebSocket mode: whether the message is text. */
  readonly text?: boolean;
}

/** One request stream on the channel. */
class ChannelStream implements UpgradeTransport {
  // From the client.
  readonly inbound = new BodyQueue();
  /** DATA payload bytes the client may still send. */
  inboundCredit = INITIAL_CREDIT;
  clientEnded = false;
  /** Resumes a body read waiting for the client; set with `waitingSince`. */
  wake: (() => void) | undefined;
  waitingSince: bigint | undefined;
  received = 0;
  // To the client.
  sendCredit = INITIAL_CREDIT;
  readonly outbox = new Fifo<Outgoing>();
  outboxBytes = 0;
  /** While something is queued: when the last of it was sent, or when it was queued. */
  unsentSince: bigint | undefined;
  queued = false;
  /** `outboxBytes`, with a fixed cost for each message after the first: tiny ones count too. */
  get outboxCost() {
    return this.outboxBytes + Math.max(0, this.outbox.length - 1) * QUEUED_ENTRY_COST;
  }
  /** END payload to send once the outbox is empty. */
  pendingEnd: Uint8Array | undefined;
  serverEnded = false;
  private drainWaiters: Array<{ readonly bytes: number; readonly resume: () => void }> = [];
  // Both.
  reset = false;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  socket: ChannelWebSocket | undefined;

  readonly mux: ChannelMux;
  readonly id: number;
  readonly ws: boolean;
  readonly contentLength: number | undefined;

  constructor(mux: ChannelMux, id: number, ws: boolean, contentLength: number | undefined) {
    this.mux = mux;
    this.id = id;
    this.ws = ws;
    this.contentLength = contentLength;
  }

  get ended() {
    return this.reset || this.serverEnded;
  }

  buffered = () => this.outboxBytes;

  drained = (bytes: number) =>
    Effect.callback<void>((resume) => {
      if (this.outboxBytes <= bytes || this.ended) return resume(Effect.void);
      const waiter = { bytes, resume: () => resume(Effect.void) };
      this.drainWaiters.push(waiter);
      return Effect.sync(() => {
        this.drainWaiters = this.drainWaiters.filter((w) => w !== waiter);
      });
    });

  destroy = () => this.mux.resetStream(this, "cancel");

  notifyDrained() {
    if (this.drainWaiters.length === 0) return;
    const ready = this.drainWaiters.filter((w) => this.ended || this.outboxBytes <= w.bytes);
    if (ready.length === 0) return;
    this.drainWaiters = this.drainWaiters.filter((w) => !ready.includes(w));
    for (const waiter of ready) waiter.resume();
  }

  /** Queues body bytes (or, with `text` set, one WebSocket message) for the scheduler. */
  enqueue(data: Uint8Array, text?: boolean) {
    if (this.ended || this.pendingEnd !== undefined) return;
    this.outbox.push(text === undefined ? { data, offset: 0 } : { data, offset: 0, text });
    this.outboxBytes += data.byteLength;
    this.unsentSince ??= this.mux.now();
    this.mux.schedule(this);
    this.mux.enforceGuestBudget();
  }

  /** Sends END after everything queued. */
  end(payload: Uint8Array = new Uint8Array(0)) {
    if (this.ended || this.pendingEnd !== undefined) return;
    this.pendingEnd = payload;
    if (this.outbox.length === 0) this.mux.sendEnd(this);
  }

  /** Waits until at most one frame of body is queued; false once the stream ended. */
  readonly writable = Effect.suspend(() =>
    this.drained(MAX_DATA_BYTES).pipe(Effect.map(() => !this.ended)),
  );
}

/** The WebSocket `Socket.fromWebSocket` drives for an upgrade request (`ws: true`). */
class ChannelWebSocket {
  readyState = CONNECTING;
  binaryType = "arraybuffer";
  private paused = false;
  private owedCredit = 0;
  private parts: Array<Uint8Array> = [];
  private partBytes = 0;
  private readonly listeners = new Map<string, Array<{ fn: Listener; once: boolean }>>();

  readonly stream: ChannelStream;

  constructor(stream: ChannelStream) {
    this.stream = stream;
  }

  get bufferedAmount() {
    return this.stream.outboxBytes;
  }

  /** The route took the upgrade: answer 101; messages may flow from now on. */
  accept() {
    if (this.readyState !== CONNECTING) return;
    // The client gave up before the route upgraded: the socket starts closed, so the route ends.
    if (this.stream.clientEnded) return this.stream.mux.resetStream(this.stream, "cancel");
    if (!this.stream.mux.respond(this.stream, 101, [])) {
      this.readyState = CLOSED;
      return;
    }
    this.readyState = OPEN;
  }

  addEventListener(type: string, fn: Listener, options?: { readonly once?: boolean }) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once: options?.once === true });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type);
    if (list !== undefined)
      this.listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn),
      );
  }

  private emit(type: string, event: object) {
    const list = this.listeners.get(type);
    if (list === undefined) return;
    this.listeners.set(
      type,
      list.filter((entry) => !entry.once),
    );
    for (const entry of list) entry.fn(event);
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.grant();
  }

  private grant() {
    if (this.paused || this.owedCredit < CREDIT_BATCH_BYTES) return;
    const bytes = this.owedCredit;
    this.owedCredit = 0;
    this.stream.inboundCredit += bytes;
    this.stream.mux.control(encodeCredit(this.stream.id, bytes));
  }

  /**
   * Effect's writer waits for `onSent` once much is buffered, as it does for the `ws` package. A
   * slow client is reset by the limits here instead, so the writer never waits.
   */
  send(data: string | Uint8Array, onSent?: () => void) {
    onSent?.();
    if (this.readyState !== OPEN) return;
    const text = typeof data === "string";
    this.stream.enqueue(text ? new TextEncoder().encode(data) : data, text);
    if (this.stream.outboxCost > MAX_WS_OUTBOX_BYTES) {
      this.stream.mux.resetStream(this.stream, "too_large");
    }
    this.stream.mux.enforceWsBudget();
  }

  /** Also after the client closed: its END is answered with ours. */
  close(code?: number, reason?: string) {
    if (this.readyState < CLOSING) this.readyState = CLOSING;
    this.stream.end(code === undefined ? undefined : encodeWsClose(code, reason));
  }

  /** One DATA payload from the client; false when it breaks the stream's rules. */
  onData(payload: Uint8Array): boolean {
    if (this.readyState !== OPEN || payload.byteLength === 0) return false;
    const flags = payload[0]!;
    const chunk = payload.subarray(1);
    this.partBytes += chunk.byteLength;
    this.parts.push(chunk);
    // Empty parts add no bytes, but each one takes memory until the message ends.
    if (this.partBytes > MAX_WS_MESSAGE_BYTES || this.parts.length > MAX_WS_PARTS) return false;
    this.owedCredit += payload.byteLength;
    if ((flags & WS_FLAG_MORE) === 0) {
      const message =
        this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.partBytes);
      this.parts = [];
      this.partBytes = 0;
      if ((flags & WS_FLAG_TEXT) !== 0) {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(message);
        } catch {
          return false;
        }
        this.emit("message", { data: text });
      } else {
        this.emit("message", { data: message });
      }
    }
    this.grant();
    return true;
  }

  /** The client closed (END), or the stream ended either way. */
  onClosed(code: number, reason: string) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit("close", { code, reason, wasClean: code !== 1006 });
  }
}

/** All streams of one channel: frame dispatch, credit, and the send scheduler. */
class ChannelMux {
  readonly streams = new Map<number, ChannelStream>();
  private lastId = 0;
  private ready: Array<ChannelStream> = [];
  private pumping = false;
  closed = false;

  private readonly channel: DataChannelLike;
  private readonly start: (stream: ChannelStream, head: RtcHttpRequestHead) => void;
  readonly now: () => bigint;
  readonly onClose: () => void;
  /** Anyone passed a link is one, so what a guest leaves unread is bounded. A device is trusted. */
  private readonly guest: boolean;

  constructor(
    channel: DataChannelLike,
    start: (stream: ChannelStream, head: RtcHttpRequestHead) => void,
    now: () => bigint,
    onClose: () => void,
    guest: boolean,
  ) {
    this.channel = channel;
    this.start = start;
    this.now = now;
    this.onClose = onClose;
    this.guest = guest;
  }

  /** Small frames (heads, credit, END, RESET) go out at once; only DATA waits for the window. */
  control(bytes: Uint8Array<ArrayBuffer>): boolean {
    if (this.closed || this.channel.readyState !== "open") return false;
    try {
      this.channel.send(bytes);
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  /** False when the body must not follow: the stream ended, or the head became a 502. */
  respond(stream: ChannelStream, status: number, headers: Array<[string, string]>): boolean {
    if (stream.ended) return false;
    const head = encodeResponse(stream.id, { s: status, h: headers });
    if (fitsFrame(head)) return this.control(head);
    // A route's headers (a long Content-Disposition, say) must not close every stream.
    if (this.control(encodeResponse(stream.id, { s: 502, h: [["content-length", "0"]] }))) {
      stream.end();
    }
    return false;
  }

  onMessage(data: unknown) {
    if (this.closed) return;
    if (!(data instanceof ArrayBuffer)) return this.close();
    const frame = decodeFrame(new Uint8Array(data));
    if (frame === undefined || frame.type === "res") return this.close();
    if (frame.type === "req") {
      if (frame.stream <= this.lastId) return this.close();
      this.lastId = frame.stream;
      if (this.streams.size >= (this.guest ? MAX_OPEN_GUEST_STREAMS : MAX_OPEN_STREAMS)) {
        this.control(encodeReset(frame.stream, "refused"));
        return;
      }
      const length = frame.head.h.find(([name]) => name.toLowerCase() === "content-length")?.[1];
      const contentLength = length === undefined ? undefined : Number(length);
      if (
        contentLength !== undefined &&
        !(Number.isSafeInteger(contentLength) && contentLength >= 0)
      ) {
        this.control(encodeReset(frame.stream, "protocol"));
        return;
      }
      const stream = new ChannelStream(this, frame.stream, frame.head.ws === true, contentLength);
      this.streams.set(stream.id, stream);
      this.start(stream, frame.head);
      return;
    }
    const stream = this.streams.get(frame.stream);
    if (stream === undefined) {
      // Frames for a stream that ended were in flight; one that never opened is a broken peer.
      if (frame.stream > this.lastId) this.close();
      return;
    }
    switch (frame.type) {
      case "data":
        return this.onData(stream, frame.data);
      case "end":
        return this.onEnd(stream, frame.data);
      case "credit":
        stream.sendCredit += frame.bytes;
        if (stream.sendCredit > MAX_SEND_CREDIT) return this.resetStream(stream, "protocol");
        return this.schedule(stream);
      case "reset":
        return this.abort(stream);
    }
  }

  private onData(stream: ChannelStream, data: Uint8Array) {
    if (stream.clientEnded || data.byteLength > stream.inboundCredit) {
      return this.resetStream(stream, "protocol");
    }
    stream.inboundCredit -= data.byteLength;
    if (stream.socket !== undefined) {
      if (!stream.socket.onData(data)) this.resetStream(stream, "protocol");
      return;
    }
    if (!stream.ws && data.byteLength > 0) {
      stream.received += data.byteLength;
      if (stream.contentLength !== undefined && stream.received > stream.contentLength) {
        return this.resetStream(stream, "protocol");
      }
      // Sent before the client saw our END: nothing reads it any more.
      if (stream.serverEnded) return;
      stream.inbound.push(data);
      this.wake(stream);
      return;
    }
    if (data.byteLength > 0) this.resetStream(stream, "protocol");
  }

  private onEnd(stream: ChannelStream, payload: Uint8Array) {
    if (stream.clientEnded) return this.resetStream(stream, "protocol");
    stream.clientEnded = true;
    // Before the upgrade, `accept` sees `clientEnded` instead: nothing listens for close yet.
    if (stream.socket !== undefined && stream.socket.readyState !== CONNECTING) {
      const close = decodeWsClose(payload);
      if (close === undefined) return this.resetStream(stream, "protocol");
      stream.socket.onClosed(close.code, close.reason);
    } else if (!stream.ws && stream.contentLength !== undefined) {
      if (stream.received !== stream.contentLength) return this.resetStream(stream, "protocol");
    }
    this.wake(stream);
    this.finishIfDone(stream);
  }

  private wake(stream: ChannelStream) {
    const wake = stream.wake;
    stream.wake = undefined;
    stream.waitingSince = undefined;
    wake?.();
  }

  /** Reads the request body for a web `Request`; credit is granted as the route consumes it. */
  body(stream: ChannelStream): ReadableStream<Uint8Array> {
    let owed = 0;
    const pull = (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> =>
      new Promise((resolve) => {
        const step = () => {
          // Also once answered: the rest of the body is dropped, and must not look complete.
          if (stream.ended) {
            controller.error(new Error("The request stream has ended."));
            return resolve();
          }
          const chunk = stream.inbound.shift();
          if (chunk !== undefined) {
            controller.enqueue(chunk);
            owed += chunk.byteLength;
            if (!stream.clientEnded && owed >= CREDIT_BATCH_BYTES) {
              stream.inboundCredit += owed;
              this.control(encodeCredit(stream.id, owed));
              owed = 0;
            }
            return resolve();
          }
          if (stream.clientEnded) {
            controller.close();
            return resolve();
          }
          stream.wake = step;
          stream.waitingSince = this.now();
        };
        step();
      });
    return new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
  }

  /** Puts a stream with something to send in the round-robin. */
  schedule(stream: ChannelStream) {
    if (!stream.queued && stream.outbox.length > 0 && stream.sendCredit > 0 && !stream.ended) {
      stream.queued = true;
      this.ready.push(stream);
    }
    this.pump();
  }

  /** Sends DATA round-robin, one frame per stream per turn, while the channel's window is open. */
  pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.channel.bufferedAmount < SEND_WINDOW_BYTES) {
        const stream = this.ready.shift();
        if (stream === undefined) break;
        stream.queued = false;
        const item = stream.outbox.peek();
        if (stream.ended || item === undefined) continue;
        const ws = item.text !== undefined;
        const room = Math.min(stream.sendCredit, MAX_DATA_BYTES) - (ws ? 1 : 0);
        if (room <= 0) continue;
        const remaining = item.data.byteLength - item.offset;
        const size = Math.min(remaining, room);
        const piece = item.data.subarray(item.offset, item.offset + size);
        const more = size < remaining;
        const frame = ws
          ? encodeWsData(stream.id, item.text === true, more, piece)
          : encodeData(stream.id, piece);
        if (!this.control(frame)) break;
        stream.sendCredit -= size + (ws ? 1 : 0);
        stream.outboxBytes -= size;
        item.offset += size;
        if (!more) stream.outbox.shift();
        stream.unsentSince = stream.outbox.length === 0 ? undefined : this.now();
        if (stream.outbox.length === 0 && stream.pendingEnd !== undefined) this.sendEnd(stream);
        stream.notifyDrained();
        this.schedule(stream);
      }
    } finally {
      this.pumping = false;
    }
  }

  sendEnd(stream: ChannelStream) {
    if (stream.ended) return;
    const payload = stream.pendingEnd ?? new Uint8Array(0);
    stream.pendingEnd = undefined;
    stream.serverEnded = true;
    this.control(encodeEnd(stream.id, payload));
    if (stream.socket !== undefined && payload.byteLength >= 2) {
      const close = decodeWsClose(payload);
      if (close !== undefined) stream.socket.onClosed(close.code, close.reason);
    } else {
      stream.socket?.onClosed(1005, "");
    }
    stream.inbound.clear();
    this.wake(stream);
    stream.notifyDrained();
    this.finishIfDone(stream);
  }

  private finishIfDone(stream: ChannelStream) {
    if (stream.serverEnded && stream.clientEnded) this.streams.delete(stream.id);
  }

  /** Sends RESET and drops the stream. */
  resetStream(stream: ChannelStream, code: RtcHttpResetCode) {
    if (stream.reset) return;
    if (!stream.serverEnded || !stream.clientEnded) this.control(encodeReset(stream.id, code));
    this.abort(stream);
  }

  /** The stream is gone (RESET either way, or the channel closed): stop its route. */
  abort(stream: ChannelStream) {
    if (stream.reset) return;
    stream.reset = true;
    this.streams.delete(stream.id);
    stream.outbox.clear();
    stream.outboxBytes = 0;
    stream.unsentSince = undefined;
    stream.inbound.clear();
    stream.socket?.onClosed(1006, "");
    stream.notifyDrained();
    this.wake(stream);
    stream.fiber?.interruptUnsafe();
  }

  /** Resets the WebSocket streams with the most unsent output until the channel is within budget. */
  enforceWsBudget() {
    for (;;) {
      let total = 0;
      let fullest: ChannelStream | undefined;
      for (const stream of this.streams.values()) {
        if (!stream.ws) continue;
        total += stream.outboxCost;
        if (fullest === undefined || stream.outboxCost > fullest.outboxCost) fullest = stream;
      }
      if (total <= MAX_WS_CHANNEL_OUTBOX_BYTES || fullest === undefined) return;
      this.resetStream(fullest, "too_large");
    }
  }

  /** Resets a guest's fullest responses until what is queued beside the largest is within budget. */
  enforceGuestBudget() {
    while (this.guest) {
      let total = 0;
      let fullest: ChannelStream | undefined;
      for (const stream of this.streams.values()) {
        total += stream.outboxBytes;
        if (fullest === undefined || stream.outboxBytes > fullest.outboxBytes) fullest = stream;
      }
      if (fullest === undefined) return;
      if (total - fullest.outboxBytes <= MAX_GUEST_CHANNEL_OUTBOX_BYTES) return;
      this.resetStream(fullest, "too_large");
    }
  }

  /**
   * Resets streams whose request body stalled while the client had credit to send it, and a guest's
   * whose queued response did. An event stream with nothing to send has nothing queued.
   */
  sweep(timeoutNanos: bigint) {
    const now = this.now();
    for (const stream of this.streams.values()) {
      const since = stream.waitingSince ?? (this.guest ? stream.unsentSince : undefined);
      if (since !== undefined && now - since >= timeoutNanos) {
        this.resetStream(stream, "timeout");
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams.values()) this.abort(stream);
    this.ready = [];
    this.channel.close();
    this.onClose();
  }
}

/** Closes a file response's stream; a no-op once it was read to the end. */
const destroyRaw = (response: HttpServerResponse.HttpServerResponse) => {
  const raw = response.body._tag === "Raw" ? response.body.body : undefined;
  if (typeof raw === "object" && raw !== null && "destroy" in raw) {
    (raw as { destroy: () => void }).destroy();
  }
};

const responseHeaders = (response: HttpServerResponse.HttpServerResponse) => {
  const headers: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(response.headers)) {
    if (!DROPPED_RESPONSE_HEADERS.has(name)) headers.push([name, value]);
  }
  return headers;
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;

const toBytes = (chunk: unknown): Uint8Array | undefined =>
  typeof chunk === "string"
    ? new TextEncoder().encode(chunk)
    : chunk instanceof Uint8Array
      ? chunk
      : undefined;

/** Writes a response to its stream with backpressure from credit and the channel window. */
const writeResponse = (
  stream: ChannelStream,
  method: string,
  response: HttpServerResponse.HttpServerResponse,
): Effect.Effect<void> => {
  const raw = response.body._tag === "Raw" ? response.body.body : undefined;
  const discard = Effect.sync(() => destroyRaw(response));
  // An upgraded socket closes with the request scope, right after this.
  if (stream.socket !== undefined && stream.socket.readyState !== CONNECTING) return discard;
  if (!stream.mux.respond(stream, response.status, responseHeaders(response))) return discard;
  if (method === "HEAD" || HttpServerResponse.omitsBody(response)) {
    stream.end();
    return discard;
  }
  const write = (chunk: Uint8Array) =>
    Effect.suspend(() => {
      stream.enqueue(chunk);
      return stream.writable;
    });
  const finish = Effect.sync(() => stream.end());
  const body = response.body;
  switch (body._tag) {
    case "Empty":
      return finish;
    case "Uint8Array":
      return write(body.body).pipe(Effect.andThen(finish));
    case "FormData":
      return writeIterable(stream, new Response(body.formData).body ?? [], write, finish);
    case "Stream":
      return body.stream.pipe(
        Stream.runForEachWhile((chunk) => write(chunk)),
        // `toHandled` runs this uninterruptible: a quiet event stream would outlive its client.
        Effect.interruptible,
        Effect.andThen(finish),
        Effect.catchCause(() => Effect.sync(() => stream.mux.resetStream(stream, "internal"))),
      );
    case "Raw": {
      const bytes = toBytes(raw);
      if (bytes !== undefined) return write(bytes).pipe(Effect.andThen(finish));
      if (isAsyncIterable(raw)) return writeIterable(stream, raw, write, finish);
      return Effect.sync(() => stream.mux.resetStream(stream, "internal"));
    }
  }
};

/** Node readables (file responses) and web streams, pulled one chunk per opening of the window. */
const writeIterable = (
  stream: ChannelStream,
  iterable: AsyncIterable<unknown> | Iterable<unknown>,
  write: (chunk: Uint8Array) => Effect.Effect<boolean>,
  finish: Effect.Effect<void>,
) =>
  Stream.fromAsyncIterable(
    Symbol.asyncIterator in iterable
      ? iterable
      : (async function* () {
          yield* iterable;
        })(),
    (cause) => cause,
  ).pipe(
    Stream.runForEachWhile((chunk) => {
      const bytes = toBytes(chunk);
      if (bytes !== undefined) return write(bytes);
      return Effect.sync(() => {
        stream.mux.resetStream(stream, "internal");
        return false;
      });
    }),
    Effect.andThen(finish),
    Effect.catchCause(() => Effect.sync(() => stream.mux.resetStream(stream, "internal"))),
  );

const unauthorized = HttpServerResponse.jsonUnsafe(
  { code: "session_revoked", message: "This device's access has ended." },
  { status: 401 },
);

/**
 * The `RtcHttpChannel` that serves through `router`. Created where the routes are, and the router
 * is read on the first request, once every route has registered.
 */
export const make = Effect.gen(function* () {
  const router = yield* HttpRouter.HttpRouter;
  const sessions = yield* SessionStore.SessionStore;
  const clock = yield* Clock.Clock;
  const routeContext = yield* Effect.context<never>();
  let app: ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> | undefined;

  const handle = Effect.fn("RtcHttpChannel.request")(function* (
    mux: ChannelMux,
    stream: ChannelStream,
    head: RtcHttpRequestHead,
    session: EnvironmentAuth.AuthenticatedSession,
  ) {
    yield* Effect.annotateCurrentSpan({ "http.request.method": head.m });
    const target = channelRequestTarget(head, session.guest !== undefined);
    if (target === undefined) {
      return yield* writeResponse(
        stream,
        head.m,
        HttpServerResponse.text("Not Found", { status: 404 }),
      );
    }
    // Re-read per request: a revoked or expired session stops at once, narrowed scopes apply.
    const grant = yield* sessions.currentGrant(session.sessionId).pipe(Effect.option);
    if (Option.isNone(grant)) return mux.resetStream(stream, "internal");
    if (Option.isNone(grant.value)) {
      return yield* writeResponse(stream, head.m, unauthorized);
    }
    const current = { ...session, ...grant.value };
    const hasBody = head.m !== "GET" && head.m !== "HEAD";
    // Request refuses some methods (CONNECT, TRACE) and malformed header values.
    const webRequest = yield* Effect.option(
      Effect.try({
        try: () =>
          new Request(target.url, {
            method: head.m,
            headers: target.headers,
            ...(hasBody ? { body: mux.body(stream), duplex: "half" } : {}),
          } as RequestInit),
        catch: () => "invalid_request" as const,
      }),
    );
    if (Option.isNone(webRequest)) return mux.resetStream(stream, "protocol");
    const base = HttpServerRequest.fromWeb(webRequest.value);
    let request = base;
    if (stream.ws) {
      const socket = new ChannelWebSocket(stream);
      stream.socket = socket;
      const upgrade = Socket.fromWebSocket(
        Effect.acquireRelease(
          Effect.sync(() => {
            socket.accept();
            return socket as unknown as globalThis.WebSocket;
          }),
          (ws) => Effect.sync(() => ws.close()),
        ),
        { disableReconnects: true },
      );
      request = Object.create(base, { upgrade: { value: upgrade } }) as typeof base;
    }
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The router's own type; toHandled turns every failure into a response.
    app ??= router.asHttpEffect();
    // A RESET between the route returning and the write starting would leak a file's descriptor.
    let response: HttpServerResponse.HttpServerResponse | undefined;
    const handled = HttpEffect.toHandled(
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- As above.
      app.pipe(Effect.tap((returned) => Effect.sync(() => (response = returned)))),
      (req, out) => writeResponse(stream, req.method, out),
    );
    yield* handled.pipe(
      Effect.ensuring(Effect.sync(() => response !== undefined && destroyRaw(response))),
      Effect.provideContext(
        Context.add(
          Context.add(routeContext, HttpServerRequest.HttpServerRequest, request),
          RtcChannelRequest,
          { session: current, transport: stream },
        ),
      ),
    );
  });

  const serve = Effect.fn("RtcHttpChannel.serve")(function* (
    channel: DataChannelLike,
    session: EnvironmentAuth.AuthenticatedSession,
  ) {
    const run = yield* FiberSet.makeRuntime<never>();
    const closed = yield* Deferred.make<void>();
    const mux: ChannelMux = new ChannelMux(
      channel,
      (stream, head) => {
        stream.fiber = run(
          handle(mux, stream, head, session).pipe(
            Effect.catchCause(() => Effect.sync(() => mux.resetStream(stream, "internal"))),
          ),
        );
      },
      () => clock.monotonicTimeNanosUnsafe(),
      () => Deferred.doneUnsafe(closed, Effect.void),
      session.guest !== undefined,
    );
    channel.bufferedAmountLowThreshold = LOW_WATER_BYTES;
    channel.addEventListener("message", (event: unknown) =>
      mux.onMessage((event as { readonly data?: unknown }).data),
    );
    channel.addEventListener("bufferedamountlow", () => mux.pump());
    channel.addEventListener("close", () => mux.close());
    if (channel.readyState === "closed") mux.close();
    yield* Effect.addFinalizer(() => Effect.sync(() => mux.close()));
    const timeoutNanos = Duration.toNanosUnsafe(STALL_TIMEOUT);
    yield* Effect.sleep(STALL_SWEEP).pipe(
      Effect.andThen(Effect.sync(() => mux.sweep(timeoutNanos))),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Deferred.await(closed);
  }, Effect.scoped);

  return RtcHttpChannel.of({ serve });
});
