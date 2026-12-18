// Native loads on RTC routes (images, media, downloads, WebViews): the native library listens on
// 127.0.0.1 and hands each request here to run on the route's executor, like web's Service Worker.
// Any app on the phone can reach loopback, so only read-only paths under a secret are served; the
// app's own requests call the route's RtcHttpLink instead.
import type { EnvironmentId } from "@t3tools/contracts";
import {
  makeStreamResponse,
  RtcHttpBridge,
  type RtcHttpExecutor,
} from "@t3tools/client-runtime/rtc";
import type { F10BridgeEvent, F10Rtc } from "@t3tools/mobile-f10-rtc-native";
import { envResponseHeaders } from "@t3tools/shared/devProxy";
import { epubPreviewPath, isEpubReaderPath } from "@t3tools/shared/filePreview";
import { isLoopbackReadPath } from "@t3tools/shared/rtc/loopback";

/** The least recently used grant goes first; its asset token expires within the hour anyway. */
const MAX_RENDER_GRANTS = 256;
const ASSET_PATH = /^\/api\/assets\/([^/?#]+)\/([^#]*)(#.*)?$/;
const DOCUMENT_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)\s*(?:;|$)/i;
// Render grants get theirs from the native bridge, which also adds no-referrer and nosniff.
const ENV_DOCUMENT_CSP = "sandbox; default-src 'self' data: blob:";
/** On top of the native sandbox: the EPUB reader's scripts reach nothing beyond its grant. */
const readerCsp = (base: string) =>
  [
    "default-src 'none'",
    `script-src ${base}`,
    `style-src ${base} 'unsafe-inline'`,
    `font-src ${base} data:`,
    `img-src ${base} data: blob:`,
    `media-src ${base} blob:`,
    `connect-src ${base}`,
    // The reader's sandbox shim starts its workers from data: URLs that import the bundle's.
    `worker-src ${base} data:`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
const FORWARDED_HEADERS = ["range", "ifNoneMatch", "ifModifiedSince", "accept"] as const;
const FORWARDED_HEADER_NAMES = {
  range: "range",
  ifNoneMatch: "if-none-match",
  ifModifiedSince: "if-modified-since",
  accept: "accept",
} as const;
const LOOPBACK_SECRET_URL = /127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{22}/g;

/** Hides loopback bridge URLs, whose secret would let any app on the phone load through them. */
export const scrubLoopbackUrls = (text: string): string =>
  text.replace(LOOPBACK_SECRET_URL, "127.0.0.1/<redacted>");

export interface Foreground {
  readonly current: () => boolean;
  readonly subscribe: (listener: (foreground: boolean) => void) => () => void;
}

type RenderGrant =
  | {
      readonly kind: "render";
      readonly environmentId: EnvironmentId;
      /** `/api/assets/<token>/` */
      readonly prefix: string;
      readonly secret: string;
    }
  | {
      /** The EPUB reader's static files and the one book it opens, at their own paths. */
      readonly kind: "reader";
      readonly environmentId: EnvironmentId;
      /** `/api/assets/<token>/<file>?<query>` */
      readonly asset: string;
      readonly secret: string;
    };

interface Attachment {
  readonly executor: RtcHttpExecutor;
  readonly onReady: (ready: boolean) => void;
  readonly onLost: (() => void) | undefined;
}

interface Serving {
  readonly abort: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
}

/**
 * The response head the bridge sends for an environment response: the env header policy, then
 * a redirect leaving the secret's prefix becomes 502 and env documents get a script-free sandbox.
 */
export function loopbackResponseHead(input: {
  readonly status: number;
  readonly headers: Iterable<readonly [string, string]>;
  readonly kind: "env" | "render" | "reader";
  /** `http://127.0.0.1:<port>/<secret>/` */
  readonly base: string;
  /** Path and query under `base`, starting with `/`. */
  readonly path: string;
}): { readonly status: number; readonly headers: string } {
  const headers = envResponseHeaders(input.headers).filter(
    ([name, value]) => !/[\r\n]/.test(name) && !/[\r\n]/.test(value),
  );
  if (input.status >= 300 && input.status < 400) {
    const location = headers.find(([name]) => name.toLowerCase() === "location")?.[1];
    const target =
      location === undefined ? null : URL.parse(location, new URL(input.path.slice(1), input.base));
    if (target === null || !target.href.startsWith(input.base)) {
      return { status: 502, headers: "Content-Length: 0" };
    }
  }
  if (input.kind === "env") {
    const type = headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
    if (DOCUMENT_TYPE.test(type)) headers.push(["Content-Security-Policy", ENV_DOCUMENT_CSP]);
  }
  if (input.kind === "reader") {
    // The sandbox's opaque origin loads module scripts, fonts and the book with CORS.
    const own = headers.filter(([name]) => name.toLowerCase() !== "access-control-allow-origin");
    own.push(
      ["Access-Control-Allow-Origin", "*"],
      ["Content-Security-Policy", readerCsp(input.base)],
    );
    return {
      status: input.status,
      headers: own.map(([name, value]) => `${name}: ${value}`).join("\r\n"),
    };
  }
  return {
    status: input.status,
    headers: headers.map(([name, value]) => `${name}: ${value}`).join("\r\n"),
  };
}

export const makeLoopbackBridge = (rtc: F10Rtc, foreground: Foreground) => {
  let port: number | undefined;
  let running = false;
  let transition: Promise<void> = Promise.resolve();
  let watchingForeground: (() => void) | undefined;
  const envSecrets = new Map<EnvironmentId, string>();
  const environmentsBySecret = new Map<string, EnvironmentId>();
  const attached = new Map<EnvironmentId, Attachment>();
  /** By the scope the native bridge hands back (`${environmentId}\n${prefix}` for renders); oldest first. */
  const grants = new Map<string, RenderGrant>();
  let readers = 0;
  const serving = new Map<number, Serving>();

  const origin = () => `http://127.0.0.1:${port}/`;

  const call = (run: () => void) => {
    try {
      run();
    } catch {
      // The request already ended (cancelled, or the bridge stopped).
    }
  };

  const refuse = (request: number, status: number) => {
    call(() => rtc.bridgeRespond(request, status, "Content-Length: 0"));
    call(() => rtc.bridgeEnd(request, false));
  };

  const finish = (request: number, error: boolean) => {
    const state = serving.get(request);
    if (state === undefined) return;
    serving.delete(request);
    call(() => rtc.bridgeEnd(request, error));
  };

  const drop = (request: number) => {
    const state = serving.get(request);
    if (state === undefined) return;
    serving.delete(request);
    state.abort.abort();
    void state.reader?.cancel().catch(() => undefined);
  };

  /** Ends a request native still holds, so its connection slot frees now, not at the timeout. */
  const fail = (request: number) => {
    if (!serving.has(request)) return;
    drop(request);
    call(() => rtc.bridgeEnd(request, true));
  };

  const target = (event: F10BridgeEvent) => {
    if (event.path === undefined || event.scope === undefined) return undefined;
    if (event.secretKind === "render") {
      const grant = grants.get(event.scope);
      if (grant === undefined) return undefined;
      if (grant.kind === "reader") {
        if (event.path !== grant.asset && !isEpubReaderPath(event.path)) return undefined;
        return { ...grant, path: event.path };
      }
      return {
        environmentId: grant.environmentId,
        path: `${grant.prefix}${event.path.slice(1)}`,
        secret: grant.secret,
        kind: "render" as const,
      };
    }
    const environmentId = event.scope as EnvironmentId;
    const secret = envSecrets.get(environmentId);
    if (secret === undefined) return undefined;
    return { environmentId, path: event.path, secret, kind: "env" as const };
  };

  const serve = (event: F10BridgeEvent) => {
    const request = event.request;
    const resolved = target(event);
    if (
      resolved === undefined ||
      (resolved.kind !== "reader" && !isLoopbackReadPath(resolved.path))
    ) {
      return refuse(request, 404);
    }
    const executor = attached.get(resolved.environmentId)?.executor;
    if (executor === undefined || executor.closed()) return refuse(request, 503);
    const state: Serving = { abort: new AbortController(), reader: undefined };
    serving.set(request, state);
    const headers = FORWARDED_HEADERS.flatMap((key): Array<[string, string]> => {
      const value = event[key];
      return value === undefined ? [] : [[FORWARDED_HEADER_NAMES[key], value]];
    });
    executor
      .request({
        method: event.method ?? "GET",
        path: resolved.path,
        headers,
        signal: state.abort.signal,
      })
      .then(
        (response) => {
          if (serving.get(request) !== state) {
            void response.body?.cancel().catch(() => undefined);
            return;
          }
          const head = loopbackResponseHead({
            status: response.status,
            headers: response.headers,
            kind: resolved.kind,
            base: `${origin()}${resolved.secret}/`,
            path: event.path!,
          });
          if (head.status === response.status) state.reader = response.body?.getReader();
          else void response.body?.cancel().catch(() => undefined);
          try {
            rtc.bridgeRespond(request, head.status, head.headers);
          } catch {
            return fail(request);
          }
          // HEAD and bodiless statuses: the bridge cancels instead of pulling.
          if (state.reader === undefined) finish(request, false);
        },
        () => {
          if (serving.get(request) !== state) return;
          serving.delete(request);
          call(() => rtc.bridgeEnd(request, true));
        },
      );
  };

  const pull = (request: number) => {
    const state = serving.get(request);
    const reader = state?.reader;
    if (state === undefined || reader === undefined) return;
    reader.read().then(
      ({ done, value }) => {
        if (serving.get(request) !== state) return;
        if (done) return finish(request, false);
        try {
          rtc.bridgeChunk(request, value.buffer as ArrayBuffer, value.byteOffset, value.byteLength);
        } catch {
          fail(request);
        }
      },
      () => {
        if (serving.get(request) !== state) return;
        finish(request, true);
      },
    );
  };

  const onEventsReady = () => {
    // Native re-arms this only after a drain, so drain before anything can throw.
    const events = rtc.bridgeTakeEvents();
    for (const event of events) {
      try {
        if (event.kind === "request") serve(event);
        else if (event.kind === "pull") pull(event.request);
        else drop(event.request);
      } catch {
        finish(event.request, true);
      }
    }
  };

  /** Starts the listener; true when the port is the one earlier URLs carry. */
  const start = () => {
    const previous = port;
    port = rtc.bridgeStart(onEventsReady);
    running = true;
    return previous === undefined || previous === port;
  };

  const wanted = () => foreground.current() && attached.size > 0;

  /** Listens only while the app is in the foreground with a route attached. Start and stop never overlap. */
  const sync = () => {
    transition = transition.then(async () => {
      if (wanted() === running) return;
      if (running) {
        running = false;
        for (const { onReady } of attached.values()) onReady(false);
        await rtc.bridgeStop().catch(() => undefined);
        // The cancels for open requests were queued before the stop returned.
        onEventsReady();
        for (const request of serving.keys()) drop(request);
        return;
      }
      let samePort: boolean;
      try {
        samePort = start();
      } catch {
        return;
      }
      if (samePort) {
        for (const { onReady } of attached.values()) onReady(true);
        return;
      }
      // Native keeps the port for the process, so this shouldn't happen; if it does, every URL
      // handed out is stale (and another app may hold the old port): forget them all and re-dial.
      forgetSecrets();
      for (const { onLost } of attached.values()) onLost?.();
    });
  };

  const forgetSecrets = () => {
    for (const secret of [...envSecrets.values(), ...[...grants.values()].map((g) => g.secret)]) {
      call(() => rtc.bridgeUnregister(secret));
    }
    envSecrets.clear();
    environmentsBySecret.clear();
    grants.clear();
  };

  const envSecret = (environmentId: EnvironmentId) => {
    let secret = envSecrets.get(environmentId);
    if (secret === undefined) {
      secret = rtc.bridgeRegister("env", environmentId);
      envSecrets.set(environmentId, secret);
      environmentsBySecret.set(secret, environmentId);
    }
    return secret;
  };

  const baseUrl = (environmentId: EnvironmentId) => {
    if (port === undefined) {
      // The first base URL needs a port; listen once to learn it, and stop if nothing attaches.
      start();
      sync();
    }
    return `${origin()}${envSecret(environmentId)}/`;
  };

  const attach = (
    environmentId: EnvironmentId,
    executor: RtcHttpExecutor,
    onReady: (ready: boolean) => void,
    onLost?: () => void,
  ) => {
    watchingForeground ??= foreground.subscribe(sync);
    const attachment: Attachment = { executor, onReady, onLost };
    attached.set(environmentId, attachment);
    if (running) onReady(true);
    else sync();
    return () => {
      if (attached.get(environmentId) !== attachment) return;
      attached.delete(environmentId);
      sync();
    };
  };

  /**
   * Whether `url` reaches the bridge's port on loopback, under any spelling: such URLs carry a
   * secret and must never be handed to another app (browser, share sheet).
   */
  const isBridgeUrl = (url: string): boolean => {
    const parsed = URL.parse(url);
    if (port === undefined || parsed === null || !/^https?:$/.test(parsed.protocol)) return false;
    const host = parsed.hostname;
    const loopback =
      /^127\./.test(host) ||
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "[::1]" ||
      host.startsWith("[::ffff:");
    return loopback && parsed.port === String(port);
  };

  /** The environment whose base URL `url` is under, for app reads that skip the bridge. */
  const environmentOf = (url: string): EnvironmentId | undefined => {
    if (port === undefined || !url.startsWith(origin())) return undefined;
    const rest = url.slice(origin().length);
    const slash = rest.indexOf("/");
    return slash > 0 ? environmentsBySecret.get(rest.slice(0, slash)) : undefined;
  };

  /**
   * The WebView URL for agent HTML at `src` (an environment asset under this bridge): a secret of
   * its own for the asset token's prefix, served with the render sandbox, so the page can't read
   * the environment's other assets. Anything else comes back unchanged.
   */
  const renderUrl = (src: string): string => {
    const environmentId = environmentOf(src);
    const rest = src.slice(origin().length);
    const asset =
      environmentId === undefined ? null : ASSET_PATH.exec(rest.slice(rest.indexOf("/")));
    if (environmentId === undefined || asset === null) return src;
    const prefix = `/api/assets/${asset[1]}/`;
    const key = `${environmentId}\n${prefix}`;
    let grant = grants.get(key);
    if (grant !== undefined) grants.delete(key);
    else grant = { kind: "render", environmentId, prefix, secret: register(key) };
    grants.set(key, grant);
    return `${origin()}${grant.secret}/${asset[2]}${asset[3] ?? ""}`;
  };

  const register = (key: string) => {
    const secret = rtc.bridgeRegister("render", key);
    if (grants.size >= MAX_RENDER_GRANTS) {
      const [oldestKey, oldest] = grants.entries().next().value!;
      grants.delete(oldestKey);
      call(() => rtc.bridgeUnregister(oldest.secret));
    }
    return secret;
  };

  /**
   * The EPUB reader for the environment asset at `src`, scripted under a grant of its own that
   * serves only the reader's static files and that one asset. `close` revokes it. Undefined when
   * `src` isn't under this bridge.
   */
  const openEpubReader = (src: string, name: string) => {
    const environmentId = environmentOf(src);
    const url = URL.parse(src);
    if (environmentId === undefined || url === null) return undefined;
    const asset = url.pathname.slice(url.pathname.indexOf("/", 1)) + url.search;
    if (!asset.startsWith("/api/assets/") || !isLoopbackReadPath(asset)) return undefined;
    const key = `${environmentId}\nreader ${++readers}`;
    const grant: RenderGrant = { kind: "reader", environmentId, asset, secret: register(key) };
    grants.set(key, grant);
    return {
      url: `${origin()}${grant.secret}/${epubPreviewPath(asset, name)}`,
      close: () => {
        if (grants.get(key) !== grant) return;
        grants.delete(key);
        call(() => rtc.bridgeUnregister(grant.secret));
      },
    };
  };

  return {
    service: RtcHttpBridge.of({ baseUrl, attach, makeResponse: makeStreamResponse }),
    renderUrl,
    openEpubReader,
    environmentOf,
    isBridgeUrl,
  };
};

export type LoopbackBridge = ReturnType<typeof makeLoopbackBridge>;
