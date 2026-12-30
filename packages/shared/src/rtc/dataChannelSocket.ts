// Presents a reliable, ordered RTCDataChannel as the WebSocket shape Effect's
// `Socket.fromWebSocket` reads, so the `/ws` RPC protocol runs unchanged over WebRTC.
import * as Schema from "effect/Schema";

import { Fifo } from "./fifo.ts";

/**
 * The W3C surface of a browser data channel, which the server's RTC channels also implement. Binary messages arrive as `ArrayBuffer` (browsers need `binaryType` set for that).
 */
export interface DataChannelLike {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "close" | "error" | "bufferedamountlow",
    listener: (event: unknown) => void,
  ): void;
}

export class DataChannelSocketError extends Schema.TaggedError<DataChannelSocketError>()(
  "DataChannelSocketError",
  { reason: Schema.Literals(["not_open", "binary_unsupported", "oversized", "queue_full"]) },
) {
  override get message() {
    return `data channel socket: ${this.reason}`;
  }
}

// SCTP messages above ~256 KiB are not portable, so frames travel as parts well below that. The
// prefix marks every part but the last; no JSON frame starts with it.
const PART_PREFIX = "\u001f";
const PART_CHARS = 16 * 1024; // ≤ 48 KiB of UTF-8
const HIGH_WATER_BYTES = 1024 * 1024;
const LOW_WATER_BYTES = 256 * 1024;
/** Charged for each queued message or part, so that empty ones can't get past a limit. */
export const QUEUED_ENTRY_COST = 128;
/** `/ws` takes ws's default `maxPayload` (100 MiB); a peer can't make a reassembled frame bigger. */
const MAX_FRAME_CHARS = 100 * 1024 * 1024;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

// The DOM names for these are missing where the server compiles this file.
type AddEventListenerArgs = Parameters<EventTarget["addEventListener"]>;

function withProps<T extends object>(event: Event, props: T): Event & T {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, enumerable: true });
  }
  return event as Event & T;
}

const messageData = (event: unknown): unknown =>
  typeof event === "object" && event !== null && "data" in event ? event.data : undefined;

/** Splits a frame into channel messages, never between the halves of a surrogate pair. */
function splitFrame(data: string): Array<string> {
  const parts: Array<string> = [];
  let start = 0;
  while (data.length - start > PART_CHARS) {
    let cut = start + PART_CHARS;
    const code = data.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    parts.push(PART_PREFIX + data.slice(start, cut));
    start = cut;
  }
  parts.push(data.slice(start));
  return parts;
}

/**
 * CONNECTING until a channel is attached and open. A dialer can create it before signaling
 * finishes and either `attach` the channel or `fail` with a typed cause, which the `error` event
 * carries as `error` and `failure` keeps.
 */
export class DataChannelWebSocket extends EventTarget {
  readyState = CONNECTING;
  binaryType = "arraybuffer";
  failure: unknown = undefined;
  private channel: DataChannelLike | undefined;
  private readonly queue = new Fifo<string>();
  private queuedChars = 0;
  private pending = "";
  // A peer may send right after `open`, before anyone reads (Effect's socket subscribes only once
  // `/ws` has authenticated). EventTarget drops events nobody listens to, so they wait here.
  private inbox: Array<string> | undefined = [];
  private read = false;
  private unreadCost = 0;
  private readonly onClose: (() => void) | undefined;
  private readonly onQueued: (() => void) | undefined;

  /**
   * `onQueued` runs when something starts to wait here, a send the peer hasn't taken or a message
   * before the first read: a limit on `queuedCost` goes there.
   */
  constructor(
    channel?: DataChannelLike,
    options?: { readonly onClose?: () => void; readonly onQueued?: () => void },
  ) {
    super();
    this.onClose = options?.onClose;
    this.onQueued = options?.onQueued;
    if (channel !== undefined) this.attach(channel);
  }

  override addEventListener(
    type: string,
    listener: AddEventListenerArgs[1],
    options?: AddEventListenerArgs[2],
  ) {
    super.addEventListener(type, listener, options);
    if (type !== "message" || listener === null || this.inbox === undefined) return;
    this.read = true;
    this.unreadCost = 0;
    if (this.inbox.length === 0) {
      this.inbox = undefined;
      return;
    }
    // After the caller finishes subscribing; frames arriving meanwhile queue behind these.
    queueMicrotask(() => {
      const held = this.inbox ?? [];
      this.inbox = undefined;
      for (const data of held) this.deliver(data);
    });
  }

  private deliver(data: string) {
    if (this.inbox !== undefined) this.inbox.push(data);
    else this.dispatchEvent(withProps(new Event("message"), { data }));
  }

  attach(channel: DataChannelLike) {
    if (this.readyState === CLOSED || this.channel !== undefined) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.bufferedAmountLowThreshold = LOW_WATER_BYTES;
    channel.addEventListener("bufferedamountlow", () => this.flush());
    channel.addEventListener("message", (event) => {
      const data = messageData(event);
      if (typeof data !== "string") return;
      if (!this.read) {
        this.unreadCost += data.length + QUEUED_ENTRY_COST;
        this.onQueued?.();
        if (this.readyState === CLOSED) return;
      }
      if (this.pending.length + data.length > MAX_FRAME_CHARS) {
        this.pending = "";
        this.fail(new DataChannelSocketError({ reason: "oversized" }), "message too big");
        return;
      }
      if (data.startsWith(PART_PREFIX)) {
        this.pending += data.slice(PART_PREFIX.length);
        return;
      }
      const whole = this.pending === "" ? data : this.pending + data;
      this.pending = "";
      this.deliver(whole);
    });
    channel.addEventListener("close", () => this.finish(1006, "data channel closed"));
    channel.addEventListener("error", (event) => {
      this.dispatchEvent(withProps(new Event("error"), { error: event }));
    });
    const open = () => {
      if (this.readyState !== CONNECTING) return;
      this.readyState = OPEN;
      this.dispatchEvent(new Event("open"));
      this.flush();
    };
    if (channel.readyState === "open") open();
    else channel.addEventListener("open", open);
  }

  /** Ends the socket with a typed cause, also when its channel never came up. */
  fail(cause: unknown, reason = "data channel failed") {
    if (this.readyState === CLOSED) return;
    this.failure = cause;
    this.dispatchEvent(withProps(new Event("error"), { error: cause }));
    this.close(1006, reason);
  }

  send(data: string | Uint8Array) {
    if (this.readyState === CONNECTING) throw new DataChannelSocketError({ reason: "not_open" });
    if (this.readyState !== OPEN) return;
    if (typeof data !== "string") {
      throw new DataChannelSocketError({ reason: "binary_unsupported" });
    }
    for (const part of splitFrame(data)) {
      this.queue.push(part);
      this.queuedChars += part.length;
    }
    this.flush();
    if (this.queue.length > 0) this.onQueued?.();
  }

  private flush() {
    const channel = this.channel;
    if (channel === undefined || channel.readyState !== "open") return;
    while (this.queue.length > 0 && channel.bufferedAmount < HIGH_WATER_BYTES) {
      const part = this.queue.shift()!;
      this.queuedChars -= part.length;
      channel.send(part);
    }
  }

  /** What waits here, for a limit: characters and a fixed cost for each part. */
  get queuedCost() {
    return this.queuedChars + this.queue.length * QUEUED_ENTRY_COST + this.unreadCost;
  }

  /** Whether anyone has listened for messages. */
  get isRead() {
    return this.read;
  }

  /** Bytes in the channel plus characters still queued here. */
  get bufferedAmount() {
    return (this.channel?.bufferedAmount ?? 0) + this.queuedChars;
  }

  close(code = 1000, reason = "") {
    if (this.readyState === CLOSED) return;
    this.channel?.close();
    this.finish(code, reason);
  }

  private finish(code: number, reason: string) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.queue.clear();
    this.queuedChars = 0;
    this.pending = "";
    if (!this.read) {
      this.inbox = [];
      this.unreadCost = 0;
    }
    this.dispatchEvent(withProps(new Event("close"), { code, reason, wasClean: code === 1000 }));
    this.onClose?.();
  }
}
