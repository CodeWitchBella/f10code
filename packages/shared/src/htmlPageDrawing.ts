/**
 * Draws an agent's HTML page through a browser's CDP: headless Chrome's in the server, or a hidden
 * view's in the desktop app.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { graphemePrefix } from "./graphemes.ts";
import { HTML_RENDER_COLUMN_WIDTH } from "./htmlRender.ts";
import type { ThemeAppearance } from "./themePalettes.ts";
import { parseUrl } from "./url.ts";

export class HtmlRenderBrowserError extends Schema.TaggedError<HtmlRenderBrowserError>()(
  "HtmlRenderBrowserError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    output: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    signal: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const exit =
      this.exitCode !== undefined
        ? ` (exit code ${this.exitCode})`
        : this.signal !== undefined
          ? ` (signal ${this.signal})`
          : "";
    return `The browser could not render the page: ${this.reason}${exit}.`;
  }
}

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
// What is read of each text the page wrote, before anything searches or joins it.
const MAX_READ_TEXT_CHARS = 2_000;
export const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
// Chrome blocks file access; images arrive inlined. Browser-only .localhost permits secure contexts and HTTP resources.
// Pinning the main frame and forbidding popups keeps captures on the page.
const PAGE_ORIGIN = "http://t3-page.localhost";
export const PAGE_URL = `${PAGE_ORIGIN}/page.html`;
const PAGE_NAME = "page.html";
// What Chrome reports for a request that headless Chrome's dead proxy, or the headers the desktop app
// gives a page, stopped. All but the first name the address first, in quotes or alone at the end.
const NO_NETWORK_ERROR =
  /net::ERR_(?:PROXY_CONNECTION_FAILED|NETWORK_ACCESS_REVOKED)|Network access revoked|violates the following Content Security Policy directive/;
const MAX_REFUSED_HOSTS = 10;
const NO_NETWORK_NOTE =
  "html_preview has no network, so remote fonts, images, styles, and scripts did not load. Inline them.";
const blockedHostsNote = (hosts: ReadonlySet<string>) =>
  `html_preview reaches only HTTPS hosts on this VM thread's network allowlist, so these were blocked: ${[...hosts].join(", ")}. Inline what they provide, or ask the user to allow them.`;
const MEASURE_CONCURRENCY = 3;
/** Far more of a page's text than anyone searches for. */
const MAX_PAGE_TEXT_CHARS = 65_536;
const TEXT_READ_TIMEOUT_MS = 500;

// Pages reach 25 MiB; use Node's encoder.
const pageBody = (html: string) =>
  Buffer.from(Buffer.from(html, "utf8").toString("base64"), "latin1");

const RemoteObject = Schema.Struct({
  type: Schema.String,
  value: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.String),
});
const decodeConsoleApiCalled = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, args: Schema.Array(RemoteObject) }),
);
const decodeExceptionThrown = Schema.decodeUnknownOption(
  Schema.Struct({
    exceptionDetails: Schema.Struct({
      text: Schema.String,
      exception: Schema.optional(RemoteObject),
    }),
  }),
);
const decodeRequestPaused = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    request: Schema.Struct({ url: Schema.String }),
    frameId: Schema.optional(Schema.String),
    resourceType: Schema.optional(Schema.String),
  }),
);
const decodeLogEntryAdded = Schema.decodeUnknownOption(
  Schema.Struct({
    entry: Schema.Struct({
      level: Schema.String,
      text: Schema.String,
      url: Schema.optional(Schema.String),
    }),
  }),
);

/** The host a NO_NETWORK_ERROR is about, `http://<host>` where HTTP was the reason. */
const refusedHost = (text: string) => {
  const address = /^[^']*'([^']*)'/.exec(text)?.[1] ?? text.slice(text.lastIndexOf(" ") + 1);
  const url = parseUrl(address);
  if (url === null || !/^(?:https?|wss?):$/.test(url.protocol)) return undefined;
  return url.protocol === "http:" ? `http://${url.hostname}` : url.hostname;
};

// Copied, since a slice keeps the page's whole string in memory.
const readText = (text: string) =>
  text.length <= MAX_READ_TEXT_CHARS
    ? text
    : Buffer.from(text.slice(0, MAX_READ_TEXT_CHARS), "utf16le").toString("utf16le");

const clipConsoleText = (text: string) =>
  text.length <= MAX_CONSOLE_TEXT_CHARS ? text : `${graphemePrefix(text, MAX_CONSOLE_TEXT_CHARS)}…`;

const remoteObjectText = (value: typeof RemoteObject.Type) =>
  readText(
    typeof value.value === "string"
      ? value.value
      : (value.description ?? (value.value === undefined ? value.type : String(value.value))),
  );

const formatTokens = (format: string) => format.split(/(%[%sdifoOc])/).reverse();

// Chrome sends a format string and its values apart; `%c` only styles the text.
const consoleArgsText = (args: ReadonlyArray<typeof RemoteObject.Type>) => {
  const [first, ...rest] = args;
  if (first?.type !== "string") return args.map(remoteObjectText).join(" ");
  let text = "";
  const tokens = formatTokens(remoteObjectText(first));
  for (let token = tokens.pop(); token !== undefined; token = tokens.pop()) {
    if (token === "%%") text += "%";
    else if (!/^%[sdifoOc]$/.test(token)) text += token;
    else {
      const value = rest.shift();
      if (!value) text += token;
      // Text filled in by `%s` can hold placeholders of its own.
      else if (token === "%s") {
        for (const nested of formatTokens(remoteObjectText(value))) tokens.push(nested);
      } else if (token !== "%c") text += remoteObjectText(value);
    }
  }
  return [text, ...rest.map(remoteObjectText)].join(" ");
};

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  // Chrome sends the label already formatted with its count or elapsed time.
  count: "log",
  timeEnd: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

const consoleMessageFromEvent = (method: string, params: unknown): ConsoleMessage | undefined => {
  if (method === "Runtime.consoleAPICalled") {
    const event = Option.getOrUndefined(decodeConsoleApiCalled(params));
    const level = event === undefined ? undefined : CONSOLE_LEVELS[event.type];
    if (!event || !level) return undefined;
    const args = event.args.slice(0, MAX_CONSOLE_TEXT_CHARS);
    // `console.dir` shows a value as it is, never as a format string.
    const text =
      event.type === "dir" ? args.map(remoteObjectText).join(" ") : consoleArgsText(args);
    // Chrome sends only the message; its own console adds this prefix.
    return { level, text: event.type === "assert" ? `Assertion failed: ${text}` : text };
  }
  if (method === "Runtime.exceptionThrown") {
    const details = Option.getOrUndefined(decodeExceptionThrown(params))?.exceptionDetails;
    if (!details) return undefined;
    const { exception, text } = details;
    // A thrown string, boolean, null or undefined has no description.
    const thrown = exception ? `${text} ${remoteObjectText(exception)}` : text;
    return { level: "error", text: readText(exception?.description ?? thrown) };
  }
  if (method === "Log.entryAdded") {
    const entry = Option.getOrUndefined(decodeLogEntryAdded(params))?.entry;
    return entry && (entry.level === "error" || entry.level === "warning")
      ? {
          level: entry.level,
          text: entry.url ? `${readText(entry.text)} ${readText(entry.url)}` : readText(entry.text),
        }
      : undefined;
  }
  return undefined;
};

// Wait for fonts and two paint frames to capture late layout.
export const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
// scrollHeight is at least viewport height; use the root box for shorter pages.
export const MEASURE_EXPRESSION =
  "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";

/** The text a reader sees. A non-rendered body falls back to raw text, including script source. */
export const PAGE_TEXT_EXPRESSION = String.raw`document.documentElement.checkVisibility() && document.body && getComputedStyle(document.body).display !== "none" ? document.body.innerText.replace(/\s+/g, " ").trim().slice(0, ${MAX_PAGE_TEXT_CHARS}) : ""`;

const PageText = Schema.String.check(Schema.isMaxLength(MAX_PAGE_TEXT_CHARS));
/** Text for Find is optional: a page that is slow or odd has none. */
export const readPageText = (read: Effect.Effect<unknown, HtmlRenderBrowserError>) =>
  read.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PageText)),
    // Chrome's evaluation timeout excludes time waiting for a busy renderer to reply.
    Effect.timeout(TEXT_READ_TIMEOUT_MS),
    Effect.orElseSucceed(() => ""),
  );

const Navigation = Schema.Struct({ errorText: Schema.optional(Schema.String) });
const Measured = Schema.Struct({ result: Schema.Struct({ value: Schema.Finite }) });

export const unexpectedResult = (method: string, cause: unknown) =>
  new HtmlRenderBrowserError({ reason: `${method} returned an unexpected result`, cause });

/**
 * A CDP session attached to one blank page: all that drawing a page needs of a browser. What
 * starts the browser must keep the page off the network and local files itself.
 */
export interface CdpPage {
  readonly mainFrameId: string;
  readonly send: (
    method: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, HtmlRenderBrowserError>;
  /** Sends without waiting for the answer, so event handlers may use it. */
  readonly post: (method: string, params: Record<string, unknown>) => Effect.Effect<void>;
  /** Answers a `Fetch.requestPaused` with an HTML page, `body` in base64. */
  readonly fulfill: (requestId: string, body: Uint8Array) => Effect.Effect<void>;
  /** Fails once the browser is gone. */
  readonly lost: Effect.Effect<never, HtmlRenderBrowserError>;
}

/** Opens a page that closes with its scope. `onEvent` gets the page's CDP events in order. */
export type OpenCdpPage = (
  onEvent: (method: string, params: unknown) => Effect.Effect<void>,
) => Effect.Effect<CdpPage, HtmlRenderBrowserError, Scope.Scope>;

/** The page's only way out, if it has one. Without one it has no network. */
export interface PageProxy {
  readonly port: number;
  /** Hosts it refused so far. */
  readonly blocked: ReadonlySet<string>;
}

/** What an author is told of a page's console, and of the network it was refused. */
export const pageConsole = (proxy: PageProxy | undefined) => {
  const consoleMessages: Array<ConsoleMessage> = [];
  let omittedConsoleMessages = 0;
  let triedNetwork = false;
  const refusedHosts = new Set<string>();
  return {
    add: (message: ConsoleMessage) => {
      if (NO_NETWORK_ERROR.test(message.text)) {
        triedNetwork = true;
        const host = refusedHost(message.text);
        if (host !== undefined && refusedHosts.size < MAX_REFUSED_HOSTS) refusedHosts.add(host);
      }
      if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
        omittedConsoleMessages += 1;
        return;
      }
      consoleMessages.push({
        level: message.level,
        text: clipConsoleText(message.text.replaceAll(PAGE_URL, PAGE_NAME)),
      });
    },
    omit: (count: number) => {
      omittedConsoleMessages += count;
    },
    messages: (): ReadonlyArray<ConsoleMessage> => {
      const blocked = new Set([...(proxy?.blocked ?? []), ...refusedHosts]);
      return [
        ...consoleMessages,
        ...(omittedConsoleMessages === 0
          ? []
          : [
              {
                level: "warning" as const,
                text: `${omittedConsoleMessages} more console messages were omitted.`,
              },
            ]),
        ...(proxy === undefined && triedNetwork
          ? [{ level: "warning" as const, text: NO_NETWORK_NOTE }]
          : []),
        ...(proxy !== undefined && blocked.size > 0
          ? [{ level: "warning" as const, text: blockedHostsNote(blocked) }]
          : []),
      ];
    },
  };
};

/** An open page, ready to load. */
export interface PreparedPage {
  /** Its height, once loaded and settled. */
  readonly load: (urlFragment: string) => Effect.Effect<number, HtmlRenderBrowserError>;
  readonly text: Effect.Effect<string>;
  /** A PNG in base64. */
  readonly screenshot: (height: number) => Effect.Effect<string, HtmlRenderBrowserError>;
  readonly consoleMessages: () => ReadonlyArray<ConsoleMessage>;
}

export type PreparePage = (
  width: number,
  appearance: ThemeAppearance,
  proxy: PageProxy | undefined,
) => Effect.Effect<PreparedPage, HtmlRenderBrowserError, Scope.Scope>;

/** Sets up an open page to show T3's page and nothing else in its main frame. */
const preparePage = Effect.fnUntraced(function* (
  open: OpenCdpPage,
  body: Uint8Array,
  width: number,
  appearance: ThemeAppearance,
  proxy: PageProxy | undefined,
): Effect.fn.Return<PreparedPage, HtmlRenderBrowserError, Scope.Scope> {
  let loaded: Deferred.Deferred<void> | undefined;
  const pageLog = pageConsole(proxy);

  const onEvent = Effect.fnUntraced(function* (method: string, params: unknown) {
    if (method === "Page.loadEventFired") {
      return yield* loaded ? Deferred.succeed(loaded, undefined) : Effect.void;
    }
    if (method === "Fetch.requestPaused") {
      const paused = Option.getOrUndefined(decodeRequestPaused(params));
      if (!paused) return yield* Effect.void;
      const url = paused.request.url.split("#", 1)[0]!;
      if (url === PAGE_URL) {
        return yield* page.fulfill(paused.requestId, body);
      }
      // Subframes may show data: pages; the main frame stays on T3's page.
      const otherSiteFrame =
        paused.resourceType === "Document" &&
        paused.frameId !== page.mainFrameId &&
        !url.startsWith(`${PAGE_ORIGIN}/`);
      return yield* otherSiteFrame
        ? page.post("Fetch.continueRequest", { requestId: paused.requestId })
        : page.post("Fetch.failRequest", {
            requestId: paused.requestId,
            errorReason: "AccessDenied",
          });
    }
    const message = consoleMessageFromEvent(method, params);
    if (message) pageLog.add(message);
    return yield* Effect.void;
  });
  // No event comes before `page` is set: they start with the `enable` calls below.
  const page: CdpPage = yield* open((method, params) =>
    onEvent(method, params).pipe(Effect.asVoid),
  );

  const call = <A>(method: string, params: Record<string, unknown>, result: Schema.Decoder<A>) =>
    page
      .send(method, params)
      .pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(result)(value).pipe(
            Effect.mapError((cause) => unexpectedResult(method, cause)),
          ),
        ),
      );

  yield* page.send("Page.enable", {});
  yield* page.send("Runtime.enable", {});
  yield* page.send("Log.enable", {});
  yield* page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: appearance }],
  });
  // NO_NETWORK_ARGS silences WebRTC, but it would still bind UDP sockets. Runs before page scripts in every frame.
  yield* page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;",
    runImmediately: true,
  });
  // Intercept T3's page and all document navigations to keep the main frame on it.
  yield* page.send("Fetch.enable", {
    patterns: [{ urlPattern: `${PAGE_ORIGIN}/*` }, { urlPattern: "*", resourceType: "Document" }],
  });
  yield* page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: VIEWPORT_HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  return {
    load: Effect.fnUntraced(function* (urlFragment: string) {
      loaded = yield* Deferred.make<void>();
      const navigation = yield* call(
        "Page.navigate",
        { url: `${PAGE_URL}${urlFragment}` },
        Navigation,
      );
      if (navigation.errorText) {
        return yield* new HtmlRenderBrowserError({ reason: "the page could not be opened" });
      }
      yield* Effect.raceFirst(Deferred.await(loaded), page.lost);
      yield* page.send("Runtime.evaluate", { expression: SETTLE_EXPRESSION, awaitPromise: true });
      const measured = yield* call(
        "Runtime.evaluate",
        { expression: MEASURE_EXPRESSION, returnByValue: true },
        Measured,
      );
      return Math.max(0, Math.ceil(measured.result.value));
    }),
    text: readPageText(
      call(
        "Runtime.evaluate",
        {
          expression: PAGE_TEXT_EXPRESSION,
          returnByValue: true,
          timeout: TEXT_READ_TIMEOUT_MS,
        },
        Schema.Struct({ result: Schema.Struct({ value: Schema.Unknown }) }),
      ).pipe(Effect.map(({ result }) => result.value)),
    ),
    screenshot: (height: number) =>
      call(
        "Page.captureScreenshot",
        {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
        },
        Schema.Struct({ data: Schema.String }),
      ).pipe(Effect.map(({ data }) => data)),
    consoleMessages: pageLog.messages,
  };
});

export interface CaptureInput {
  readonly html: string;
  readonly width: number;
  readonly urlFragment: string;
  readonly appearance: ThemeAppearance;
  /** The proxy the browser was started with. */
  readonly proxy?: PageProxy | undefined;
}

/** Draws the page with an open browser. The caller limits how long it may take. */
export const captureWith = (open: OpenCdpPage, { html, ...input }: CaptureInput) => {
  const body = pageBody(html);
  return capturePrepared((...page) => preparePage(open, body, ...page), input);
};

export const capturePrepared = Effect.fn("htmlPageDrawing.capture")(function* (
  prepare: PreparePage,
  input: Omit<CaptureInput, "html">,
) {
  const page = yield* prepare(input.width, input.appearance, input.proxy);
  const contentHeight = yield* page.load(input.urlFragment);
  const capturedHeight = Math.max(1, Math.min(contentHeight, MAX_CAPTURE_HEIGHT));
  const png = yield* page.screenshot(capturedHeight);
  return { png, contentHeight, capturedHeight, consoleMessages: page.consoleMessages() };
}, Effect.scoped);

export interface MeasureInput {
  readonly html: string;
  readonly widths: ReadonlyArray<number>;
  readonly urlFragment: string;
}

/** Fresh load per width, since pages may lay out only at load. */
export const measureWith = (open: OpenCdpPage, { html, ...input }: MeasureInput) => {
  const body = pageBody(html);
  return measurePrepared((...page) => preparePage(open, body, ...page), input);
};

export const measurePrepared = Effect.fn("htmlPageDrawing.measure")(function* (
  prepare: PreparePage,
  input: Omit<MeasureInput, "html">,
) {
  let text = "";
  const heights = yield* Effect.forEach(
    input.widths,
    (width) =>
      prepare(width, "dark", undefined).pipe(
        Effect.flatMap((page) =>
          Effect.gen(function* () {
            const height = yield* page.load(input.urlFragment);
            if (width === HTML_RENDER_COLUMN_WIDTH) text = yield* page.text;
            return [width, height] as const;
          }),
        ),
        Effect.scoped,
      ),
    { concurrency: MEASURE_CONCURRENCY },
  );
  return { heights, text };
});
