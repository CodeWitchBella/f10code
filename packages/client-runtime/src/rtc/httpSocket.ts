// A WebSocket-shaped stream on an RTC peer's "http" channel (WebSocket mode, `ws: true`): the
// client end of the upgrade routes RtcHttpServer dispatches. The rules are in
// docs/internals/05_remote.md, "HTTP channel".
import {
  decodeWsClose,
  encodeCredit,
  encodeEnd,
  encodeReset,
  encodeWsClose,
  encodeWsData,
  type HttpChannelFrame,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_OUTBOX_BYTES,
  WS_FLAG_MORE,
  WS_FLAG_TEXT,
} from "@t3tools/shared/rtc/httpChannelFrames";

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const CREDIT_BATCH_BYTES = INITIAL_CREDIT / 2;
const CHUNK_BYTES = MAX_DATA_BYTES - 1;
/**
 * For the upgrade, and for the server's END after close(): a route stuck writing to its target
 * never answers, so the stream is reset (the server interrupts the route) and the socket closes 1006.
 */
const HANDSHAKE_TIMEOUT_MS = 30_000;

const encoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function withProps<T extends object>(event: Event, props: T): Event & T {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, enumerable: true });
  }
  return event as Event & T;
}

/** What the executor gives a socket: control frames go out at once, DATA waits for `pump`. */
export interface RtcSocketHost {
  readonly send: (bytes: Uint8Array<ArrayBuffer>) => void;
  readonly pump: () => void;
  /** Both sides ended, or the stream was reset: the id is free on both ends. */
  readonly release: (socket: RtcChannelSocket) => void;
}

interface Outgoing {
  readonly data: Uint8Array;
  readonly text: boolean;
  offset: number;
}

const copyBytes = (data: ArrayBufferLike | ArrayBufferView): Uint8Array<ArrayBuffer> =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    : new Uint8Array(new Uint8Array(data));

/**
 * Speaks the browser WebSocket API (events, `on*` handlers, `binaryType`, `bufferedAmount`), plus
 * `pause()`/`resume()` to stop granting the server credit, and a `bufferedamountlow` event when
 * `bufferedAmount` falls to `bufferedAmountLowThreshold`, for byte pipes that need backpressure.
 */
export class RtcChannelSocket extends EventTarget {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;

  readyState = CONNECTING;
  binaryType: BinaryType = "blob";
  readonly protocol = "";
  readonly extensions = "";
  bufferedAmountLowThreshold = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  /** The upgrade's refusal (any status but 101), for callers that read its headers. */
  refusal: { readonly status: number; readonly headers: Headers } | undefined;

  readonly url: string;
  readonly id: number;
  private readonly host: RtcSocketHost;
  private outbox: Array<Outgoing> = [];
  private queuedBytes = 0;
  sendCredit = INITIAL_CREDIT;
  private received = 0;
  private granted = 0;
  private owedCredit = 0;
  private paused = false;
  private parts: Array<Uint8Array> = [];
  private partBytes = 0;
  private opened = false;
  private pendingEnd: Uint8Array | undefined;
  private localEnded = false;
  private remoteEnded = false;
  private done = false;
  private closeCode: { readonly code: number; readonly reason: string } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failing = false;

  constructor(host: RtcSocketHost, id: number, url: string) {
    super();
    this.host = host;
    this.id = id;
    this.url = url;
    this.startTimer();
  }

  private startTimer() {
    clearTimeout(this.timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- a browser WebSocket API, outside any Effect runtime.
    this.timer = setTimeout(() => {
      this.reset("cancel");
      this.fail();
    }, HANDSHAKE_TIMEOUT_MS);
  }

  get bufferedAmount() {
    return this.queuedBytes;
  }

  override dispatchEvent(event: Event): boolean {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === "function") handler.call(this, event);
    return super.dispatchEvent(event);
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob) {
    if (this.readyState === CONNECTING) {
      throw new DOMException("The socket is still connecting.", "InvalidStateError");
    }
    if (this.readyState !== OPEN || this.localEnded) return;
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      throw new TypeError("RTC socket: Blob messages are not supported");
    }
    const text = typeof data === "string";
    const bytes = text ? encoder.encode(data) : copyBytes(data as ArrayBufferLike);
    // The server reassembles at most this much; past it the stream would be reset anyway.
    if (bytes.byteLength > MAX_WS_MESSAGE_BYTES) {
      this.closeWith(1009, "message too big");
      return;
    }
    this.outbox.push({ data: bytes, text, offset: 0 });
    this.queuedBytes += bytes.byteLength;
    this.host.pump();
  }

  close(code?: number, reason?: string) {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
      throw new DOMException(`The close code ${code} is not allowed.`, "InvalidAccessError");
    }
    if (reason !== undefined && encoder.encode(reason).byteLength > 123) {
      throw new DOMException("The close reason is longer than 123 bytes.", "SyntaxError");
    }
    if (this.readyState >= CLOSING) return;
    if (this.readyState === CONNECTING) {
      // The upgrade is abandoned: the server resets the stream, or drops it unanswered.
      this.closeCode = { code: 1006, reason: "" };
      this.readyState = CLOSING;
      this.reset("cancel");
      this.fail();
      return;
    }
    this.readyState = CLOSING;
    this.startTimer();
    this.endLocal(code === undefined ? new Uint8Array(0) : encodeWsClose(code, reason));
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.grant();
  }

  /** The next DATA frame to send, within `credit`, or undefined when nothing can go now. */
  nextFrame(): Uint8Array<ArrayBuffer> | undefined {
    const item = this.outbox[0];
    if (item === undefined || this.localEnded || this.sendCredit < 2) return undefined;
    const remaining = item.data.byteLength - item.offset;
    const size = Math.min(remaining, CHUNK_BYTES, this.sendCredit - 1);
    const more = size < remaining;
    const frame = encodeWsData(
      this.id,
      item.text,
      more,
      item.data.subarray(item.offset, item.offset + size),
    );
    this.sendCredit -= size + 1;
    this.queuedBytes -= size;
    item.offset += size;
    if (!more) this.outbox.shift();
    if (this.queuedBytes <= this.bufferedAmountLowThreshold && this.readyState === OPEN) {
      queueMicrotask(() => {
        if (this.readyState === OPEN && this.queuedBytes <= this.bufferedAmountLowThreshold) {
          this.dispatchEvent(new Event("bufferedamountlow"));
        }
      });
    }
    if (this.outbox.length === 0 && this.pendingEnd !== undefined) {
      const payload = this.pendingEnd;
      this.pendingEnd = undefined;
      queueMicrotask(() => this.sendEnd(payload));
    }
    return frame;
  }

  get wantsToSend() {
    return this.outbox.length > 0 && !this.localEnded && this.sendCredit >= 2;
  }

  /** One frame for this stream; false when the peer broke the channel's rules. */
  onFrame(frame: Exclude<HttpChannelFrame, { type: "req" }>): boolean {
    if (this.done) return true;
    switch (frame.type) {
      case "res":
        if (this.opened) return (this.protocolError(), true);
        if (frame.head.s === 101) return (this.onOpen(), true);
        this.refusal = { status: frame.head.s, headers: headersOf(frame.head.h) };
        // The route answered without upgrading; its body is of no use here.
        this.reset("cancel");
        this.fail();
        return true;
      case "data":
        return (this.onData(frame.data), true);
      case "end":
        return (this.onEnd(frame.data), true);
      case "credit":
        this.sendCredit += frame.bytes;
        this.host.pump();
        return true;
      case "reset":
        this.finish();
        this.fail();
        return true;
    }
  }

  /** The channel closed under the stream. */
  onChannelClosed() {
    if (this.done) return;
    this.finish();
    this.fail();
  }

  private onOpen() {
    clearTimeout(this.timer);
    this.opened = true;
    this.readyState = OPEN;
    this.dispatchEvent(new Event("open"));
    this.host.pump();
  }

  private onData(payload: Uint8Array) {
    if (!this.opened || this.remoteEnded || payload.byteLength === 0) return this.protocolError();
    this.received += payload.byteLength;
    if (this.received > INITIAL_CREDIT + this.granted) return this.protocolError();
    const flags = payload[0]!;
    const chunk = payload.subarray(1);
    this.partBytes += chunk.byteLength;
    if (this.partBytes > MAX_WS_OUTBOX_BYTES) return this.protocolError();
    this.parts.push(chunk);
    this.owedCredit += payload.byteLength;
    if ((flags & WS_FLAG_MORE) === 0) {
      const message = concat(this.parts, this.partBytes);
      this.parts = [];
      this.partBytes = 0;
      if (this.readyState === OPEN) {
        let data: string | ArrayBuffer | Blob;
        if ((flags & WS_FLAG_TEXT) !== 0) {
          try {
            data = textDecoder.decode(message);
          } catch {
            return this.protocolError();
          }
        } else {
          data = this.binaryType === "blob" ? new Blob([message]) : message.buffer;
        }
        this.dispatchEvent(withProps(new Event("message"), { data }));
      }
    }
    this.grant();
  }

  private grant() {
    if (this.paused || this.remoteEnded || this.owedCredit < CREDIT_BATCH_BYTES) return;
    const bytes = this.owedCredit;
    this.owedCredit = 0;
    this.granted += bytes;
    this.host.send(encodeCredit(this.id, bytes));
  }

  private onEnd(payload: Uint8Array) {
    if (!this.opened || this.remoteEnded) return this.protocolError();
    const close = decodeWsClose(payload);
    if (close === undefined) return this.protocolError();
    this.remoteEnded = true;
    this.closeCode ??= close;
    // Answer with our own END, echoing the code as a WebSocket close handshake does.
    if (!this.localEnded) {
      this.readyState = CLOSING;
      this.outbox = [];
      this.queuedBytes = 0;
      this.pendingEnd = undefined;
      this.sendEnd(payload.byteLength === 0 ? payload : encodeWsClose(close.code));
    }
    if (this.localEnded) this.finishClean();
  }

  /** Queued messages go first, then END: the close follows the last send like on a real socket. */
  private endLocal(payload: Uint8Array) {
    if (this.localEnded || this.pendingEnd !== undefined) return;
    if (this.outbox.length === 0) return this.sendEnd(payload);
    this.pendingEnd = payload;
  }

  private sendEnd(payload: Uint8Array) {
    if (this.localEnded || this.done) return;
    this.localEnded = true;
    this.outbox = [];
    this.queuedBytes = 0;
    this.host.send(encodeEnd(this.id, payload as Uint8Array<ArrayBuffer>));
    if (this.remoteEnded) this.finishClean();
  }

  private finishClean() {
    if (this.done) return;
    this.finish();
    this.readyState = CLOSED;
    const { code, reason } = this.closeCode ?? { code: 1005, reason: "" };
    this.dispatchEvent(withProps(new Event("close"), { code, reason, wasClean: true }));
  }

  private closeWith(code: number, reason: string) {
    this.closeCode = { code, reason };
    this.readyState = CLOSING;
    this.reset("too_large");
    this.fail();
  }

  private protocolError() {
    this.reset("protocol");
    this.fail();
  }

  private reset(code: "cancel" | "protocol" | "too_large") {
    if (this.done) return;
    if (!(this.localEnded && this.remoteEnded)) this.host.send(encodeReset(this.id, code));
    this.finish();
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.outbox = [];
    this.queuedBytes = 0;
    this.parts = [];
    this.pendingEnd = undefined;
    this.host.release(this);
  }

  /**
   * The abrupt end a browser reports: `error`, then `close` with 1006 (or the local code), queued
   * like a browser's so close() and send() never call handlers re-entrantly.
   */
  private fail() {
    if (this.readyState === CLOSED || this.failing) return;
    this.failing = true;
    this.readyState = CLOSING;
    queueMicrotask(() => {
      this.readyState = CLOSED;
      this.dispatchEvent(new Event("error"));
      const { code, reason } = this.closeCode ?? { code: 1006, reason: "" };
      this.dispatchEvent(withProps(new Event("close"), { code, reason, wasClean: false }));
    });
  }
}

const concat = (parts: ReadonlyArray<Uint8Array>, total: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const headersOf = (list: ReadonlyArray<readonly [string, string]>) => {
  const headers = new Headers();
  for (const [name, value] of list) {
    try {
      headers.append(name, value);
    } catch {}
  }
  return headers;
};
