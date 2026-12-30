import type { RtcHttpRequestHead } from "@t3tools/contracts/rtc";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  decodeFrame,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeRequest,
  type HttpChannelFrame,
  MAX_DATA_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/** The browser's end of "http", in memory. `held` stops DRAINED so bufferedAmount only grows. */
export class FakeChannel implements DataChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  held = false;
  readonly frames: Queue.Queue<HttpChannelFrame>;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(frames: Queue.Queue<HttpChannelFrame>) {
    this.frames = frames;
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  private emit(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  send(data: string | Uint8Array) {
    if (typeof data === "string") throw new Error("text on the http channel");
    const frame = decodeFrame(data.slice());
    if (frame === undefined) throw new Error("the server sent a malformed frame");
    if (this.held) this.bufferedAmount += data.byteLength;
    Queue.offerUnsafe(this.frames, frame);
  }

  deliver(bytes: Uint8Array) {
    this.emit("message", { data: bytes.slice().buffer });
  }

  drain() {
    this.bufferedAmount = 0;
    this.emit("bufferedamountlow");
  }

  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close");
  }
}

export interface ChannelResponse {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
}

/** A minimal client: sends frames and collects each stream's response from the server's frames. */
export const makeClient = (
  send: (bytes: Uint8Array) => void,
  frames: Queue.Queue<HttpChannelFrame>,
) => {
  let nextId = 1;
  const pending = new Map<number, Array<HttpChannelFrame>>();
  const take = Effect.fn("client.take")(function* (stream: number) {
    for (;;) {
      const queued = pending.get(stream);
      const first = queued?.shift();
      if (first !== undefined) return first;
      const frame = yield* Queue.take(frames);
      if (frame.stream === stream) return frame;
      pending.set(frame.stream, [...(pending.get(frame.stream) ?? []), frame]);
    }
  });
  const request = (head: RtcHttpRequestHead, body?: Uint8Array) => {
    const id = nextId++;
    send(encodeRequest(id, head));
    if (body !== undefined && body.byteLength > 0) {
      for (let offset = 0; offset < body.byteLength; offset += MAX_DATA_BYTES) {
        send(encodeData(id, body.subarray(offset, offset + MAX_DATA_BYTES)));
      }
    }
    // A WebSocket stream stays open: END would close it.
    if (body !== undefined || (head.ws !== true && (head.m === "GET" || head.m === "HEAD"))) {
      send(encodeEnd(id));
    }
    return id;
  };
  /** RES, then DATA (granting credit back) until END; a RESET fails with its code. */
  const response = Effect.fn("client.response")(function* (stream: number) {
    let head = yield* take(stream);
    while (head.type === "credit") head = yield* take(stream);
    if (head.type === "reset") return yield* Effect.fail(head.code);
    if (head.type !== "res") return yield* Effect.die(new Error(`expected RES, got ${head.type}`));
    const chunks: Array<Uint8Array> = [];
    for (;;) {
      const frame = yield* take(stream);
      if (frame.type === "end") break;
      if (frame.type === "reset") return yield* Effect.fail(frame.code);
      if (frame.type === "data") {
        chunks.push(frame.data);
        send(encodeCredit(stream, frame.data.byteLength));
      }
    }
    return {
      status: head.head.s,
      headers: head.head.h,
      body: Buffer.concat(chunks),
    } satisfies ChannelResponse;
  });
  /** Frames already received for `stream` that `take` hasn't returned. */
  const queued = Effect.fn("client.queued")(function* (stream: number) {
    for (const frame of yield* Queue.clear(frames)) {
      pending.set(frame.stream, [...(pending.get(frame.stream) ?? []), frame]);
    }
    return pending.get(stream) ?? [];
  });
  return { request, response, take, queued, send, nextId: () => nextId++ };
};
