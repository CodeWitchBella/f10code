// An RTC route's HTTP: the current peer's executor, whether HTTP is usable, and a `fetch` for URLs
// under the route's base URL; also the current peer's network path and its "f10-auth" client. First-party requests call it directly; the host's bridge (the web
// Service Worker) serves the browser's own loads (img, video, frames) from the same executor.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Option from "effect/Option";

import { makeRtcAuthLink, type RtcAuthClient } from "./authClient.ts";
import {
  makeRtcHttpExecutor,
  type RtcHttpBody,
  type RtcHttpExecutor,
  type RtcResponseFactory,
  type RtcSocketPool,
} from "./httpExecutor.ts";
import { RtcChannelSocket } from "./httpSocket.ts";
import type { RtcPath, RtcPeer } from "./peer.ts";

export class RtcHttpBridge extends Context.Service<
  RtcHttpBridge,
  {
    /** Absolute URL under which the page loads this environment's HTTP. */
    readonly baseUrl: (environmentId: EnvironmentId) => string;
    /**
     * Serves the browser's loads under `baseUrl` with `executor` until the returned function runs.
     * `onReady(true)` once those loads work (the Service Worker controls the page); `onLost` when
     * URLs from `baseUrl` stopped working for good, so the route re-dials for new ones.
     */
    readonly attach: (
      environmentId: EnvironmentId,
      executor: RtcHttpExecutor,
      onReady: (ready: boolean) => void,
      onLost?: () => void,
    ) => () => void;
    /** Where the platform's `Response` can't carry a stream (React Native). */
    readonly makeResponse?: RtcResponseFactory | undefined;
  }
>()("@t3tools/client-runtime/rtc/httpLink/RtcHttpBridge") {}

export interface RtcHttpLink {
  /** `fetch` for URLs under the route's base URL; it never sends a `ReadableStream` body. */
  readonly fetch: typeof globalThis.fetch;
  /**
   * `fetch` with upload progress, for a body read in slices as the channel takes it: a Blob, or
   * chunks with their total size when known (React Native, whose Blob can't be read).
   */
  readonly upload: (input: {
    readonly url: string;
    readonly method: string;
    readonly headers: HeadersInit;
    readonly body:
      | Blob
      | { readonly chunks: AsyncIterable<Uint8Array>; readonly size: number | undefined };
    readonly signal?: AbortSignal | undefined;
    readonly onUploadProgress?: ((sentBytes: number) => void) | undefined;
  }) => Promise<Response>;
  /**
   * A WebSocket route under the base URL (`ws:`/`wss:` or `http:`/`https:`), carried on the channel
   * without a ticket. Without an open channel the socket fails at once, like an unreachable host.
   * Desktop preview-tunnel pipes pass `"pipe"`, the app's own sockets the default `"app"`.
   */
  readonly webSocket: (url: string, pool?: RtcSocketPool) => RtcChannelSocket;
  /** The "http" channel is open and the host's bridge is ready. */
  readonly available: () => boolean;
  /** How the open peer reaches the environment; undefined until read, or when it can't be told. */
  readonly path: () => RtcPath | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  /** Access management with the environment's gateway, on the current peer. */
  readonly auth: RtcAuthClient;
}

/** After the first path read on attach; one more read, not polling. */
const PATH_RECHECK_MS = 2_000;

const unavailable = () => new TypeError("RTC HTTP: not connected");

const encoder = new TextEncoder();

/** A `fetch` body as the executor takes it; sets the content type `fetch` would. */
export async function requestBody(
  body: BodyInit | null | undefined,
  headers: Headers,
): Promise<Uint8Array<ArrayBuffer> | Blob | undefined> {
  if (body === null || body === undefined) return undefined;
  const setType = (type: string) => {
    if (type !== "" && !headers.has("content-type")) headers.set("content-type", type);
  };
  if (typeof body === "string") {
    setType("text/plain;charset=UTF-8");
    return encoder.encode(body);
  }
  if (body instanceof Blob) {
    setType(body.type);
    return body;
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
  }
  if (body instanceof ReadableStream) {
    throw new TypeError("RTC HTTP: stream request bodies are not supported");
  }
  // FormData and URLSearchParams: let the platform serialize them and pick the content type.
  const serialized = new Request("http://rtc.invalid/", { method: "POST", body });
  setType(serialized.headers.get("content-type") ?? "");
  return new Uint8Array(await serialized.arrayBuffer());
}

const bodySize = (body: Uint8Array | Blob) =>
  body instanceof Uint8Array ? body.byteLength : body.size;

export const makeRtcHttpLink = (input: {
  readonly environmentId: EnvironmentId;
  readonly baseUrl: string;
  readonly bridge: Option.Option<RtcHttpBridge["Service"]>;
}) => {
  const base = new URL(input.baseUrl);
  const auth = makeRtcAuthLink();
  const listeners = new Set<() => void>();
  let executor: RtcHttpExecutor | undefined;
  let ready = false;
  let path: RtcPath | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const pathOf = (url: string) => {
    const parsed = new URL(url, base);
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    }
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith(base.pathname)) {
      throw new TypeError("RTC HTTP: the URL is not under this environment's base URL");
    }
    return `/${parsed.pathname.slice(base.pathname.length)}${parsed.search}`;
  };

  const run = (
    url: string,
    method: string,
    headers: Headers,
    body: RtcHttpBody | undefined,
    size: number | undefined,
    signal: AbortSignal | undefined,
    onUploadProgress?: (sentBytes: number) => void,
  ) => {
    const current = executor;
    if (current === undefined || current.closed()) return Promise.reject(unavailable());
    if (size !== undefined) headers.set("content-length", String(size));
    return current.request({
      method,
      path: pathOf(url),
      headers: [...headers],
      body,
      signal,
      onUploadProgress,
    });
  };

  const link: RtcHttpLink = {
    fetch: async (resource, init) => {
      const request = resource instanceof Request ? resource : undefined;
      const url = request?.url ?? String(resource);
      const headers = new Headers(init?.headers ?? request?.headers);
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      const raw =
        init?.body !== undefined
          ? init.body
          : request?.body
            ? await request.arrayBuffer()
            : undefined;
      const body = await requestBody(raw, headers);
      return run(
        url,
        method,
        headers,
        body,
        body === undefined ? undefined : bodySize(body),
        init?.signal ?? request?.signal ?? undefined,
      );
    },
    upload: (upload) => {
      const { body } = upload;
      return run(
        upload.url,
        upload.method,
        new Headers(upload.headers),
        "chunks" in body ? body.chunks : body,
        body.size,
        upload.signal,
        upload.onUploadProgress,
      );
    },
    webSocket: (url, pool) => {
      const current = executor;
      if (current !== undefined && !current.closed()) return current.socket(pathOf(url), url, pool);
      const socket = new RtcChannelSocket(
        { send: () => undefined, pump: () => undefined, release: () => undefined },
        0,
        url,
      );
      queueMicrotask(() => socket.onChannelClosed());
      return socket;
    },
    available: () => ready && executor !== undefined && !executor.closed(),
    path: () => path,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    auth: auth.client,
  };

  /**
   * Follows `peer`'s "http" channel until the returned function runs. A channel that opened and
   * then closed calls `onLost` (the session reconnects); one that never opens (a server without
   * HTTP over RTC) leaves HTTP unavailable.
   */
  const attach = (peer: RtcPeer, onLost: () => void) => {
    const channel = peer.httpChannel();
    const detachAuth = auth.attach(peer);
    let detached = false;
    let opened = false;
    let detachBridge: (() => void) | undefined;
    const readPath = () =>
      void peer.path().then((read) => {
        if (detached || read === undefined || read === path) return;
        path = read;
        notify();
      });
    // Once now and once more shortly after, in case ICE switched to a better pair; no polling,
    // which would cost a stats read every second.
    readPath();
    // oxlint-disable-next-line effecttsgo/global-timers -- the link is a Promise API outside an Effect runtime, like the W3C peer it reads.
    const recheck = setTimeout(readPath, PATH_RECHECK_MS);
    const detach = () => {
      if (detached) return;
      detached = true;
      clearTimeout(recheck);
      detachAuth();
      detachBridge?.();
      if (opened || path !== undefined) {
        executor = undefined;
        ready = false;
        path = undefined;
        notify();
      }
    };
    if (channel === undefined) return detach;
    const onOpen = () => {
      if (detached || opened) return;
      opened = true;
      const current = makeRtcHttpExecutor(channel, {
        makeResponse: Option.getOrUndefined(input.bridge)?.makeResponse,
      });
      executor = current;
      if (Option.isNone(input.bridge)) return;
      detachBridge = input.bridge.value.attach(
        input.environmentId,
        current,
        (isReady) => {
          if (detached || executor !== current || ready === isReady) return;
          ready = isReady;
          notify();
        },
        () => {
          if (detached || executor !== current) return;
          detach();
          onLost();
        },
      );
    };
    if (channel.readyState === "open") onOpen();
    else channel.addEventListener("open", onOpen);
    channel.addEventListener("close", () => {
      if (detached) return;
      const wasOpen = opened;
      detach();
      if (wasOpen) onLost();
    });
    return detach;
  };

  return { link, attach };
};

/**
 * A WebSocket to an environment route: on an RTC route, a stream on its "http" channel (no
 * ticket); otherwise the browser's own WebSocket.
 */
export const openEnvironmentWebSocket = (
  prepared: { readonly rtcHttp?: RtcHttpLink | undefined },
  url: string,
): WebSocket =>
  prepared.rtcHttp === undefined
    ? new WebSocket(url)
    : (prepared.rtcHttp.webSocket(url) as unknown as WebSocket);
