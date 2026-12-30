// Runs HTTP requests over an RTC peer's "http" channel, as the client end of
// apps/server/src/rtc/RtcHttpServer.ts. The rules are in docs/internals/05_remote.md, "HTTP channel".
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  decodeFrame,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeRequest,
  encodeReset,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  SEND_WINDOW_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import type { RtcHttpResetCode } from "@t3tools/contracts/rtc";

import { RtcChannelSocket } from "./httpSocket.ts";

const CREDIT_BATCH_BYTES = INITIAL_CREDIT / 2;
const BLOB_READ_BYTES = 256 * 1024;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
// The client's split of the server's 128 streams (MAX_OPEN_STREAMS). Tunnel pipes follow a
// preview page's connections, so they get their own pool and can't starve requests or the app's
// own sockets.
const MAX_OPEN_REQUESTS = 32;
export const SOCKET_POOL_SIZES = { app: 32, pipe: 64 } as const;
export type RtcSocketPool = keyof typeof SOCKET_POOL_SIZES;

/** Never a `ReadableStream` handed to `fetch`: Firefox sends "[object ReadableStream]". */
export type RtcHttpBody = Uint8Array<ArrayBuffer> | Blob | AsyncIterable<Uint8Array>;

export interface RtcHttpRequest {
  readonly method: string;
  /** Path and query, starting with `/`. */
  readonly path: string;
  readonly headers?: Iterable<readonly [string, string]> | undefined;
  readonly body?: RtcHttpBody | undefined;
  readonly signal?: AbortSignal | undefined;
  /** May also use the slots of `urgentRequests`, so it doesn't wait behind ordinary requests. */
  readonly urgent?: boolean | undefined;
  /** Body bytes handed to the channel so far. */
  readonly onUploadProgress?: ((sentBytes: number) => void) | undefined;
}

/** Builds a response around the streamed body; React Native passes `makeStreamResponse`. */
export type RtcResponseFactory = (
  body: ReadableStream<Uint8Array> | null,
  init: { readonly status: number; readonly headers: Headers },
) => Response;

const platformResponse: RtcResponseFactory = (body, init) => new Response(body, init);

export interface RtcHttpExecutor {
  /** Like `fetch`: rejects with a TypeError when the request fails before its response head. */
  readonly request: (request: RtcHttpRequest) => Promise<Response>;
  /**
   * Opens a WebSocket route (path and query, starting with `/`) as a WebSocket-like object. No
   * ticket: the channel's session authorizes it. Past its pool's cap it fails at once.
   */
  readonly socket: (path: string, url?: string, pool?: RtcSocketPool) => RtcChannelSocket;
  readonly closed: () => boolean;
}

interface StreamState {
  readonly id: number;
  readonly method: string;
  readonly signal: AbortSignal | undefined;
  readonly urgent: boolean;
  readonly onUploadProgress: ((sentBytes: number) => void) | undefined;
  head: { resolve: (response: Response) => void; reject: (error: unknown) => void } | undefined;
  controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  wake: (() => void) | undefined;
  readonly inbound: Array<Uint8Array>;
  received: number;
  expected: number | undefined;
  granted: number;
  consumedSinceGrant: number;
  remoteEnded: boolean;
  localEnded: boolean;
  done: boolean;
  sendCredit: number;
  pending: Uint8Array | undefined;
  source: AsyncIterator<Uint8Array> | undefined;
  reading: boolean;
  sent: number;
  onAbort: (() => void) | undefined;
}

const failure = (message: string) => new TypeError(`RTC HTTP: ${message}`);

const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

async function* blobChunks(blob: Blob): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < blob.size; offset += BLOB_READ_BYTES) {
    yield new Uint8Array(await blob.slice(offset, offset + BLOB_READ_BYTES).arrayBuffer());
  }
}

const bodySource = (body: RtcHttpBody): AsyncIterator<Uint8Array> => {
  if (body instanceof Uint8Array) {
    return (async function* () {
      yield body;
    })();
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) return blobChunks(body);
  return (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
};

const contentRangeLength = (value: string | null) => {
  const match = value === null ? null : /^bytes (\d+)-(\d+)\//.exec(value.trim());
  return match === null ? undefined : Number(match[2]) - Number(match[1]) + 1;
};

/** The body length the response head promises, when it promises one. */
const expectedLength = (method: string, status: number, headers: Headers) => {
  if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) return 0;
  const length = headers.get("content-length");
  if (length !== null) {
    const parsed = Number(length);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return status === 206 ? contentRangeLength(headers.get("content-range")) : undefined;
};

/**
 * One executor per open "http" channel. Requests past the server's stream cap wait for a slot;
 * response bodies are granted credit only as they are read, so an unread body holds the server.
 */
export const makeRtcHttpExecutor = (
  channel: DataChannelLike,
  options?: {
    readonly makeResponse?: RtcResponseFactory | undefined;
    /** Requests past it wait for a slot. */
    readonly maxOpenRequests?: number | undefined;
    /** Slots beside those, for `urgent` requests only. */
    readonly urgentRequests?: number | undefined;
  },
): RtcHttpExecutor => {
  const maxOpenRequests = options?.maxOpenRequests ?? MAX_OPEN_REQUESTS;
  const maxWithUrgent = maxOpenRequests + (options?.urgentRequests ?? 0);
  const makeResponse = options?.makeResponse ?? platformResponse;
  const streams = new Map<number, StreamState>();
  const sockets = new Map<number, RtcChannelSocket>();
  const socketPools = new Map<number, RtcSocketPool>();
  const poolOpen: Record<RtcSocketPool, number> = { app: 0, pipe: 0 };
  const waitingForSlot: Array<{ readonly urgent: boolean; readonly start: () => void }> = [];
  let openOrdinary = 0;
  let nextId = 1;
  let rotation = 0;
  let closed = channel.readyState !== "open";
  channel.bufferedAmountLowThreshold = SEND_WINDOW_BYTES / 2;

  const send = (bytes: Uint8Array<ArrayBuffer>) => {
    if (closed) return;
    try {
      channel.send(bytes);
    } catch {
      fail();
    }
  };

  /** A broken channel can't be trusted for any stream: close it, which ends every stream. */
  const fail = () => {
    if (!closed) channel.close();
    shutdown();
  };

  const shutdown = () => {
    if (closed && streams.size === 0 && waitingForSlot.length === 0) return;
    closed = true;
    for (const stream of streams.values()) finish(stream, failure("the channel closed"));
    for (const socket of sockets.values()) socket.onChannelClosed();
    for (const waiting of waitingForSlot.splice(0)) waiting.start();
  };

  const hasSlot = (urgent: boolean) =>
    streams.size < maxWithUrgent && (urgent || openOrdinary < maxOpenRequests);

  const release = (stream: StreamState) => {
    if (!streams.delete(stream.id)) return;
    if (!stream.urgent) openOrdinary -= 1;
    const next = waitingForSlot.findIndex((waiting) => hasSlot(waiting.urgent));
    if (next !== -1) waitingForSlot.splice(next, 1)[0]!.start();
  };

  /** Ends the stream locally; with an error, the response (or its body) fails with it. */
  const finish = (stream: StreamState, error?: unknown) => {
    if (stream.done) return;
    stream.done = true;
    if (stream.onAbort !== undefined) stream.signal?.removeEventListener("abort", stream.onAbort);
    void stream.source?.return?.();
    stream.source = undefined;
    stream.pending = undefined;
    release(stream);
    if (error === undefined) return;
    stream.head?.reject(error);
    stream.head = undefined;
    stream.inbound.length = 0;
    try {
      stream.controller?.error(error);
    } catch {}
    stream.wake?.();
  };

  const reset = (stream: StreamState, code: RtcHttpResetCode, error: unknown) => {
    if (stream.done) return;
    // Once both sides ENDed the server has forgotten the stream.
    if (streams.has(stream.id)) send(encodeReset(stream.id, code));
    finish(stream, error);
  };

  const endLocal = (stream: StreamState) => {
    if (stream.localEnded) return;
    stream.localEnded = true;
    stream.pending = undefined;
    void stream.source?.return?.();
    stream.source = undefined;
    send(encodeEnd(stream.id));
    if (stream.remoteEnded) release(stream);
  };

  const fill = (stream: StreamState) => {
    const source = stream.source;
    if (stream.reading || stream.pending !== undefined || source === undefined) return;
    if (stream.localEnded || stream.done) return;
    stream.reading = true;
    source.next().then(
      (result) => {
        stream.reading = false;
        if (stream.done || stream.localEnded) return;
        if (result.done) return endLocal(stream);
        if (result.value.byteLength > 0) stream.pending = result.value;
        else fill(stream);
        pump();
      },
      (error) => {
        stream.reading = false;
        reset(stream, "cancel", error);
      },
    );
  };

  /** Sends DATA round-robin, one frame per stream per turn, while the window has room. */
  const pump = () => {
    while (!closed && channel.bufferedAmount < SEND_WINDOW_BYTES) {
      const ready: Array<StreamState | RtcChannelSocket> = [...streams.values()].filter(
        (stream) => stream.pending !== undefined && stream.sendCredit > 0 && !stream.localEnded,
      );
      for (const socket of sockets.values()) if (socket.wantsToSend) ready.push(socket);
      if (ready.length === 0) return;
      const stream = ready[rotation++ % ready.length]!;
      if (stream instanceof RtcChannelSocket) {
        const frame = stream.nextFrame();
        if (frame !== undefined) send(frame);
        continue;
      }
      const pending = stream.pending!;
      const size = Math.min(pending.byteLength, MAX_DATA_BYTES, stream.sendCredit);
      send(encodeData(stream.id, pending.subarray(0, size)));
      stream.sendCredit -= size;
      stream.sent += size;
      stream.pending = size === pending.byteLength ? undefined : pending.subarray(size);
      stream.onUploadProgress?.(stream.sent);
      if (stream.pending === undefined) fill(stream);
    }
  };
  channel.addEventListener("bufferedamountlow", pump);

  const deliver = (stream: StreamState) => {
    const controller = stream.controller;
    if (controller === undefined || stream.wake === undefined) return;
    const chunk = stream.inbound.shift();
    if (chunk !== undefined) {
      controller.enqueue(chunk);
      stream.consumedSinceGrant += chunk.byteLength;
      if (!stream.remoteEnded && stream.consumedSinceGrant >= CREDIT_BATCH_BYTES) {
        send(encodeCredit(stream.id, stream.consumedSinceGrant));
        stream.granted += stream.consumedSinceGrant;
        stream.consumedSinceGrant = 0;
      }
    } else if (stream.remoteEnded) {
      if (stream.expected !== undefined && stream.received !== stream.expected) {
        controller.error(
          failure(`the body ended after ${stream.received} of ${stream.expected} bytes`),
        );
      } else {
        controller.close();
      }
      finish(stream);
    } else {
      return;
    }
    const wake = stream.wake;
    stream.wake = undefined;
    wake();
  };

  const onResponse = (
    stream: StreamState,
    status: number,
    headerList: ReadonlyArray<readonly [string, string]>,
  ) => {
    const head = stream.head;
    if (head === undefined) return reset(stream, "protocol", failure("a second response head"));
    stream.head = undefined;
    const headers = new Headers();
    for (const [name, value] of headerList) {
      try {
        headers.append(name, value);
      } catch {}
    }
    if (status < 200) return reset(stream, "protocol", failure(`unexpected status ${status}`));
    stream.expected = expectedLength(stream.method, status, headers);
    const body =
      stream.expected === 0 && (stream.method === "HEAD" || NULL_BODY_STATUSES.has(status))
        ? null
        : new ReadableStream<Uint8Array>(
            {
              start: (controller) => {
                stream.controller = controller;
              },
              pull: () =>
                new Promise<void>((resolve) => {
                  stream.wake = resolve;
                  deliver(stream);
                }),
              cancel: () => reset(stream, "cancel", undefined),
            },
            { highWaterMark: 0 },
          );
    head.resolve(makeResponse(body, { status, headers }));
  };

  const onMessage = (event: unknown) => {
    const data = (event as { readonly data?: unknown }).data;
    if (!(data instanceof ArrayBuffer)) return fail();
    const frame = decodeFrame(new Uint8Array(data));
    if (frame === undefined || frame.type === "req" || frame.stream >= nextId) return fail();
    const socket = sockets.get(frame.stream);
    if (socket !== undefined) return void socket.onFrame(frame);
    const stream = streams.get(frame.stream);
    // An ended stream's frames were in flight.
    if (stream === undefined || stream.done) return;
    switch (frame.type) {
      case "res":
        return onResponse(stream, frame.head.s, frame.head.h);
      case "data": {
        if (stream.head !== undefined || stream.remoteEnded) {
          return reset(stream, "protocol", failure("body bytes outside a response"));
        }
        stream.received += frame.data.byteLength;
        if (stream.received > INITIAL_CREDIT + stream.granted) {
          return reset(stream, "protocol", failure("the server sent past its credit"));
        }
        if (stream.expected !== undefined && stream.received > stream.expected) {
          return reset(stream, "protocol", failure("the body is longer than its head said"));
        }
        if (frame.data.byteLength > 0) stream.inbound.push(frame.data);
        return deliver(stream);
      }
      case "end": {
        if (stream.head !== undefined)
          return reset(stream, "protocol", failure("no response head"));
        stream.remoteEnded = true;
        // The server answered without reading the whole body: stop sending it.
        if (stream.localEnded) release(stream);
        else endLocal(stream);
        if (stream.controller === undefined) finish(stream);
        return deliver(stream);
      }
      case "credit":
        stream.sendCredit += frame.bytes;
        return pump();
      case "reset":
        return finish(stream, failure(`the server reset the request (${frame.code})`));
    }
  };
  channel.addEventListener("message", onMessage);
  channel.addEventListener("close", shutdown);
  channel.addEventListener("error", shutdown);

  const start = (
    request: RtcHttpRequest,
    resolve: (r: Response) => void,
    reject: (e: unknown) => void,
  ) => {
    if (closed) return reject(failure("the channel is closed"));
    const signal = request.signal;
    if (signal?.aborted) return reject(abortReason(signal));
    const id = nextId++;
    const stream: StreamState = {
      id,
      method: request.method.toUpperCase(),
      signal,
      urgent: request.urgent === true,
      onUploadProgress: request.onUploadProgress,
      head: { resolve, reject },
      controller: undefined,
      wake: undefined,
      inbound: [],
      received: 0,
      expected: undefined,
      granted: 0,
      consumedSinceGrant: 0,
      remoteEnded: false,
      localEnded: false,
      done: false,
      sendCredit: INITIAL_CREDIT,
      pending: undefined,
      source: request.body === undefined ? undefined : bodySource(request.body),
      reading: false,
      sent: 0,
      onAbort: undefined,
    };
    streams.set(id, stream);
    if (!stream.urgent) openOrdinary += 1;
    if (signal !== undefined) {
      stream.onAbort = () => reset(stream, "cancel", abortReason(signal));
      signal.addEventListener("abort", stream.onAbort, { once: true });
    }
    const headers: Array<[string, string]> = [];
    for (const [name, value] of request.headers ?? []) headers.push([name.toLowerCase(), value]);
    send(encodeRequest(id, { m: stream.method, p: request.path, h: headers }));
    if (stream.source === undefined) endLocal(stream);
    else fill(stream);
  };

  const socketHost = {
    send,
    pump,
    release: (socket: RtcChannelSocket) => {
      if (!sockets.delete(socket.id)) return;
      poolOpen[socketPools.get(socket.id)!] -= 1;
      socketPools.delete(socket.id);
    },
  };

  const openSocket = (path: string, url = path, pool: RtcSocketPool = "app") => {
    const socket = new RtcChannelSocket(socketHost, nextId++, url);
    if (closed || poolOpen[pool] >= SOCKET_POOL_SIZES[pool]) {
      queueMicrotask(() => socket.onChannelClosed());
      return socket;
    }
    sockets.set(socket.id, socket);
    socketPools.set(socket.id, pool);
    poolOpen[pool] += 1;
    send(encodeRequest(socket.id, { m: "GET", p: path, h: [], ws: true }));
    return socket;
  };

  return {
    closed: () => closed,
    socket: openSocket,
    request: (request) =>
      new Promise<Response>((resolve, reject) => {
        const urgent = request.urgent === true;
        if (hasSlot(urgent) || closed) return start(request, resolve, reject);
        const queued = {
          urgent,
          start: () => {
            request.signal?.removeEventListener("abort", onAbort);
            start(request, resolve, reject);
          },
        };
        const onAbort = () => {
          const index = waitingForSlot.indexOf(queued);
          if (index !== -1) waitingForSlot.splice(index, 1);
          reject(abortReason(request.signal!));
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
        waitingForSlot.push(queued);
      }),
  };
};
