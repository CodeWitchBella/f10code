// Native loads on RTC routes (images, media, downloads, WebViews): the native library listens on
// 127.0.0.1 and hands each request here to run on the route's executor, like web's Service Worker.
// Any app on the phone can reach loopback, so only read-only paths under a secret are served; the
// app's own requests call the route's RtcHttpLink instead.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  makeStreamResponse,
  RtcHttpBridge,
  type RtcHttpExecutor,
} from "@t3tools/client-runtime/rtc";
import type { F10BridgeEvent, F10Rtc } from "@t3tools/mobile-f10-rtc-native";
import { connectionAllowlistHeaders, envResponseHeaders } from "@t3tools/shared/devProxy";
import { htmlNoNetworkPolicy } from "@t3tools/shared/htmlRender";
import { epubPreviewFragment, isEpubReaderPath } from "@t3tools/shared/filePreview";
import { pageNetworkHeaders, readPageHosts } from "@t3tools/shared/pageNetwork";
import { isLoopbackReadPath } from "@t3tools/shared/rtc/loopback";

/** The least recently used grant goes first; its asset token expires within the hour anyway. */
const MAX_RENDER_GRANTS = 256;
const ASSET_PATH = /^\/api\/assets\/([^/?#]+)\/([^#]*)(#.*)?$/;
const DOCUMENT_TYPE = /^\s*(?:text\/html|text\/xsl|[^;]*[/+]xml)\s*(?:;|$)/i;
// Render grants get theirs from the native bridge, which also adds no-referrer and nosniff.
const ENV_DOCUMENT_CSP = "sandbox; default-src 'self' data: blob:";
/** On top of the native sandbox: the EPUB reader's code runs from `base` and reads only `book`. */
const readerCsp = (base: string, book = "") =>
  [
    "default-src 'none'",
    `script-src ${base}`,
    `style-src ${base} 'unsafe-inline'`,
    `font-src ${base} data:`,
    `img-src ${base} data: blob:`,
    `media-src ${base} blob:`,
    `connect-src ${base}${book && ` ${book}`}`,
    // The reader's sandbox shim starts its workers from data: URLs that import the bundle's.
    `worker-src ${base} data:`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
/** For pages that get no network. */
const offlineHeaders = (type: string, status: number): ReadonlyArray<readonly [string, string]> => [
  ["X-DNS-Prefetch-Control", "off"],
  ...Object.entries(connectionAllowlistHeaders(type, status)),
];
/** What an HTML file's page keeps of the server's answer; `pageHeaders` sets everything else. */
const PAGE_SERVER_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "location",
]);
/**
 * On top of the native sandbox, an HTML file's page: its policy names its own grant instead of the
 * whole bridge (`'self'` to the server) and what only T3OfflinePageView's documents may do (it
 * says why).
 */
const pageHeaders = (
  base: string,
  type: string,
  status: number,
): ReadonlyArray<readonly [string, string]> => [
  // Its opaque origin loads module scripts and fonts with CORS. So it can read its own token's
  // files, which it has no way to send.
  ["Access-Control-Allow-Origin", "*"],
  // A stored copy would outlive the grant.
  ["Cache-Control", "no-store"],
  ["Content-Security-Policy", `${htmlNoNetworkPolicy(base)}; require-trusted-types-for 'script'`],
  ...offlineHeaders(type, status),
];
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

interface RenderGrant {
  readonly environmentId: EnvironmentId;
  /** `/api/assets/<token>/` */
  readonly prefix: string;
  readonly secret: string;
  /** For a VM thread's `html_render` page; every other page stays offline whatever its headers say. */
  readonly vmPage: boolean;
}

/**
 * The EPUB reader's static files, one long-lived grant per environment so the WebView caches
 * them, or the one book an open reader shows, revoked when it closes. An HTML file's page has one
 * too, which also ends with the connection it came over.
 */
type ReaderGrant =
  | { readonly kind: "statics"; readonly environmentId: EnvironmentId; readonly secret: string }
  | {
      readonly kind: "book";
      readonly environmentId: EnvironmentId;
      /** `/api/assets/<token>/<file>?<query>` */
      readonly asset: string;
      readonly secret: string;
      readonly onLost: () => void;
    }
  | {
      readonly kind: "page";
      readonly environmentId: EnvironmentId;
      /** `/api/assets/<token>/` */
      readonly prefix: string;
      readonly secret: string;
      readonly onLost: () => void;
    };

interface Target {
  readonly environmentId: EnvironmentId;
  readonly secret: string;
  readonly kind: "env" | "render" | "reader" | "page";
  /** Path and query the executor requests. */
  readonly path: string;
  readonly book?: string;
  readonly vmPage?: boolean;
}

const READER_PAGE = /^\/epub-preview\.html\?book=([\w-]{22})$/;

interface Attachment {
  readonly executor: RtcHttpExecutor;
  readonly onReady: (ready: boolean) => void;
  readonly onLost: (() => void) | undefined;
}

interface Serving {
  readonly abort: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
}

const headerLines = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.map(([name, value]) => `${name}: ${value}`).join("\r\n");

/**
 * The response head the bridge sends for an environment response: the env header policy, then
 * a redirect leaving the secret's prefix becomes 502 and env documents get a script-free sandbox.
 */
export function loopbackResponseHead(input: {
  readonly status: number;
  readonly headers: Iterable<readonly [string, string]>;
  readonly kind: "env" | "render" | "reader" | "page";
  /** `http://127.0.0.1:<port>/<secret>/` */
  readonly base: string;
  /** The book grant's base the reader page may read, for its page only. */
  readonly book?: string;
  /** For `render`: a VM thread's page, which may reach the hosts the server's header names. */
  readonly vmPage?: boolean | undefined;
  /** Path and query under `base`, starting with `/`. */
  readonly path: string;
}): { readonly status: number; readonly headers: string } {
  // The server's wildcard CORS would let any web page read the bridge; only the opaque origins of
  // the reader and an HTML file's page need CORS, and they get their own below.
  const headers = envResponseHeaders(input.headers, input.status).filter(
    ([name, value]) =>
      !/[\r\n]/.test(name) &&
      !/[\r\n]/.test(value) &&
      !name.toLowerCase().startsWith("access-control-"),
  );
  // 304 answers a revalidation of what the WebView cached; it redirects nowhere.
  if (input.status >= 300 && input.status < 400 && input.status !== 304) {
    const location = headers.find(([name]) => name.toLowerCase() === "location")?.[1];
    const target =
      location === undefined ? null : URL.parse(location, new URL(input.path.slice(1), input.base));
    if (target === null || !target.href.startsWith(input.base)) {
      return { status: 502, headers: "Content-Length: 0" };
    }
  }
  const type = headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
  if (input.kind === "env") {
    if (DOCUMENT_TYPE.test(type)) {
      const policy = ["Content-Security-Policy", ENV_DOCUMENT_CSP] as const;
      return {
        status: input.status,
        headers: headerLines([...headers, policy, ...offlineHeaders(type, input.status)]),
      };
    }
  }
  if (input.kind === "page") {
    const kept = headers.filter(([name]) => PAGE_SERVER_HEADERS.has(name.toLowerCase()));
    return {
      status: input.status,
      headers: headerLines([...kept, ...pageHeaders(input.base, type, input.status)]),
    };
  }
  if (input.kind === "render") {
    const kept = headers.filter(
      ([name]) => !/^(?:x-dns-prefetch-control|connection-allowlist)$/i.test(name),
    );
    const offline = offlineHeaders(type, input.status);
    const allowlists = headers.filter(([name]) => name.toLowerCase() === "connection-allowlist");
    const network =
      input.vmPage === true && allowlists.length === 1
        ? pageNetworkHeaders(readPageHosts(allowlists[0]![1]))
        : null;
    if (network !== null) {
      // Its own policy too, or a page could frame an allowed host, whose document has a network of
      // its own.
      kept.push(["Content-Security-Policy", network.contentPolicy]);
    }
    return {
      status: input.status,
      headers: headerLines([
        ...kept,
        ...offline.map(([name, value]): readonly [string, string] => [
          name,
          name === "Connection-Allowlist" ? (network?.connectionAllowlist ?? value) : value,
        ]),
      ]),
    };
  }
  if (input.kind === "reader") {
    // The sandbox's opaque origin loads module scripts, fonts and the book with CORS.
    headers.push(
      ["Access-Control-Allow-Origin", "*"],
      ["Content-Security-Policy", readerCsp(input.base, input.book)],
    );
  }
  return {
    status: input.status,
    headers: headerLines(headers),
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
  /** By the scope the native bridge hands back (`${environmentId}\n${prefix}`); oldest first. */
  const grants = new Map<string, RenderGrant>();
  /** By scope; outside the render LRU, bounded by the readers open. */
  const readerGrants = new Map<string, ReaderGrant>();
  let opened = 0;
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

  const target = (event: F10BridgeEvent): Target | undefined => {
    if (event.path === undefined || event.scope === undefined) return undefined;
    if (event.secretKind === "render") {
      const reader = readerGrants.get(event.scope);
      if (reader !== undefined) return readerTarget(reader, event.path);
      const grant = grants.get(event.scope);
      if (grant === undefined) return undefined;
      return {
        environmentId: grant.environmentId,
        path: `${grant.prefix}${event.path.slice(1)}`,
        secret: grant.secret,
        kind: "render" as const,
        vmPage: grant.vmPage,
      };
    }
    const environmentId = event.scope as EnvironmentId;
    const secret = envSecrets.get(environmentId);
    if (secret === undefined) return undefined;
    return { environmentId, path: event.path, secret, kind: "env" as const };
  };

  const readerTarget = (grant: ReaderGrant, path: string): Target | undefined => {
    if (grant.kind === "page") {
      return {
        environmentId: grant.environmentId,
        secret: grant.secret,
        kind: "page",
        path: `${grant.prefix}${path.slice(1)}`,
      };
    }
    const reader = {
      environmentId: grant.environmentId,
      secret: grant.secret,
      kind: "reader" as const,
    };
    if (grant.kind === "book") return path === grant.asset ? { ...reader, path } : undefined;
    const page = READER_PAGE.exec(path);
    // The page only comes with the book grant it may read.
    if (page === null) {
      const file = isEpubReaderPath(path) && path !== "/epub-preview.html";
      return file ? { ...reader, path } : undefined;
    }
    const book = [...readerGrants.values()].find(
      (g) => g.kind === "book" && g.secret === page[1] && g.environmentId === grant.environmentId,
    );
    if (book === undefined) return undefined;
    return { ...reader, path: "/epub-preview.html", book: `${origin()}${book.secret}/` };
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
            book: resolved.book,
            vmPage: resolved.vmPage,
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
    const lost = [...readerGrants.values()];
    for (const secret of [
      ...envSecrets.values(),
      ...[...grants.values(), ...lost].map((g) => g.secret),
    ]) {
      call(() => rtc.bridgeUnregister(secret));
    }
    envSecrets.clear();
    environmentsBySecret.clear();
    grants.clear();
    readerGrants.clear();
    for (const grant of lost) if (grant.kind !== "statics") grant.onLost();
  };

  const closeReaderGrant = (key: string, grant: ReaderGrant) => {
    if (readerGrants.get(key) !== grant) return false;
    readerGrants.delete(key);
    call(() => rtc.bridgeUnregister(grant.secret));
    return true;
  };

  const endPages = (environmentId: EnvironmentId) => {
    for (const [key, grant] of readerGrants) {
      if (grant.kind !== "page" || grant.environmentId !== environmentId) continue;
      if (closeReaderGrant(key, grant)) grant.onLost();
    }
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
    endPages(environmentId);
    attached.set(environmentId, attachment);
    if (running) onReady(true);
    else sync();
    return () => {
      if (attached.get(environmentId) !== attachment) return;
      attached.delete(environmentId);
      endPages(environmentId);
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
  const renderUrl = (src: string, vmPage = false): string => {
    const environmentId = environmentOf(src);
    const rest = src.slice(origin().length);
    const asset =
      environmentId === undefined ? null : ASSET_PATH.exec(rest.slice(rest.indexOf("/")));
    if (environmentId === undefined || asset === null) return src;
    const prefix = `/api/assets/${asset[1]}/`;
    const key = `${environmentId}\n${prefix}${vmPage ? "\nvm" : ""}`;
    let grant = grants.get(key);
    if (grant !== undefined) grants.delete(key);
    else {
      grant = { environmentId, prefix, secret: rtc.bridgeRegister("render", key), vmPage };
      if (grants.size >= MAX_RENDER_GRANTS) {
        const [oldestKey, oldest] = grants.entries().next().value!;
        grants.delete(oldestKey);
        call(() => rtc.bridgeUnregister(oldest.secret));
      }
    }
    grants.set(key, grant);
    return `${origin()}${grant.secret}/${asset[2]}${asset[3] ?? ""}`;
  };

  /**
   * The EPUB reader for the environment asset at `src`, scripted under the environment's reader
   * grant, which serves only the reader's static files, and reading the book through a grant of
   * its own that serves only that asset. `close` revokes the book's grant; `onLost` runs when the
   * bridge forgets it, for a fresh one. Undefined when `src` isn't under this bridge.
   */
  const openEpubReader = (src: string, name: string, onLost: () => void) => {
    const environmentId = environmentOf(src);
    const url = URL.parse(src);
    if (environmentId === undefined || url === null) return undefined;
    const asset = url.pathname.slice(url.pathname.indexOf("/", 1)) + url.search;
    if (!asset.startsWith("/api/assets/") || !isLoopbackReadPath(asset)) return undefined;
    const staticsKey = `${environmentId}\nreader`;
    let statics = readerGrants.get(staticsKey);
    if (statics === undefined) {
      statics = {
        kind: "statics",
        environmentId,
        secret: rtc.bridgeRegister("render", staticsKey),
      };
      readerGrants.set(staticsKey, statics);
    }
    const key = `${environmentId}\nbook ${++opened}`;
    const book: ReaderGrant = {
      kind: "book",
      environmentId,
      asset,
      secret: rtc.bridgeRegister("render", key),
      onLost,
    };
    readerGrants.set(key, book);
    const file = `${origin()}${book.secret}${asset}`;
    return {
      url: `${origin()}${statics.secret}/epub-preview.html?book=${book.secret}#${epubPreviewFragment(file, name)}`,
      close: () => void closeReaderGrant(key, book),
    };
  };

  /**
   * The HTML file at `src` (an environment asset under this bridge) for T3OfflinePageView, the
   * only view that may show it: under a secret of its own that serves only its asset token's
   * files. `close` revokes it; `onLost` runs when the connection ends first. Undefined when `src`
   * isn't such an asset or its environment isn't connected.
   */
  const openHtmlPage = (src: string, onLost: () => void) => {
    const environmentId = environmentOf(src);
    if (environmentId === undefined || !attached.has(environmentId)) return undefined;
    const rest = src.slice(origin().length);
    const asset = ASSET_PATH.exec(rest.slice(rest.indexOf("/")));
    if (asset === null) return undefined;
    const key = `${environmentId}\npage ${++opened}`;
    const page: ReaderGrant = {
      kind: "page",
      environmentId,
      prefix: `/api/assets/${asset[1]}/`,
      secret: rtc.bridgeRegister("render", key),
      onLost,
    };
    readerGrants.set(key, page);
    return {
      url: `${origin()}${page.secret}/${asset[2]}${asset[3] ?? ""}`,
      close: () => void closeReaderGrant(key, page),
    };
  };

  return {
    service: RtcHttpBridge.of({ baseUrl, attach, makeResponse: makeStreamResponse }),
    renderUrl,
    openEpubReader,
    openHtmlPage,
    environmentOf,
    isBridgeUrl,
  };
};

export type LoopbackBridge = ReturnType<typeof makeLoopbackBridge>;
