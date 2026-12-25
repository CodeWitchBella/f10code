import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
    return `Headless Chrome could not render the page: ${this.reason}${exit}.`;
  }
}

type BrowserFailure = HtmlRenderBrowserError;

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
const CAPTURE_TIMEOUT = "20 seconds";
// Chrome blocks file access; images arrive inlined. Browser-only .localhost permits secure contexts and HTTP resources.
// Pinning the main frame and forbidding popups keeps captures on the page.
const PAGE_ORIGIN = "http://t3-page.localhost";
const PAGE_URL = `${PAGE_ORIGIN}/page.html`;
const PAGE_NAME = "page.html";
// Every connection goes to a proxy whose name never resolves, so it fails at once and sends
// nothing. The rule covers IP addresses too, and keeps the proxy's own name from being looked up.
export const NO_NETWORK_ARGS = [
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--proxy-server=socks5://no-network.invalid:1",
  // Loopback would otherwise skip the proxy.
  "--proxy-bypass-list=<-loopback>",
  // WebRTC would otherwise send UDP, which no proxy carries.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // WebRTC would otherwise look up `.local` names by multicast, past the proxy and the rule.
  "--disable-features=WebRtcHideLocalIpsWithMdns",
];
/**
 * NO_NETWORK_ARGS with a working proxy on 127.0.0.1 in place of the dead one. Still no name is
 * looked up here, and nothing goes around the proxy: it decides what the page reaches.
 */
export const proxiedNetworkArgs = (port: number) => [
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  `--proxy-server=http://127.0.0.1:${port}`,
  ...NO_NETWORK_ARGS.slice(2),
  // Chrome's own requests would otherwise reach the proxy too.
  "--disable-background-networking",
];
// What Chrome reports for a connection NO_NETWORK_ARGS stopped, and nothing else.
const NO_NETWORK_ERROR = "net::ERR_PROXY_CONNECTION_FAILED";
const NO_NETWORK_NOTE =
  "html_preview has no network, so remote fonts, images, styles, and scripts did not load. Inline them.";
const blockedHostsNote = (hosts: ReadonlySet<string>) =>
  `html_preview reaches only HTTPS hosts on the project's VM network allowlist, so these were blocked: ${[...hosts].join(", ")}. Inline what they provide, or ask the user to allow them.`;
const MEASURE_CONCURRENCY = 3;

const textEncoder = new TextEncoder();

// Pages reach 25 MiB; use Node's encoder.
const pageBody = (html: string) =>
  Buffer.from(Buffer.from(html, "utf8").toString("base64"), "latin1");

const CdpMessage = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeCdpMessage = Schema.decodeUnknownOption(CdpMessage);
const encodeCdpCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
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

const clipConsoleText = (text: string) => {
  if (text.length <= MAX_CONSOLE_TEXT_CHARS) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(MAX_CONSOLE_TEXT_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? MAX_CONSOLE_TEXT_CHARS - 1 : MAX_CONSOLE_TEXT_CHARS;
  return `${text.slice(0, end)}…`;
};

const remoteObjectText = (value: typeof RemoteObject.Type) =>
  typeof value.value === "string"
    ? value.value
    : (value.description ?? (value.value === undefined ? value.type : String(value.value)));

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

const consoleMessageFromEvent = (method: string, params: unknown): ConsoleMessage | undefined => {
  if (method === "Runtime.consoleAPICalled") {
    const event = Option.getOrUndefined(decodeConsoleApiCalled(params));
    const level = event === undefined ? undefined : CONSOLE_LEVELS[event.type];
    return event && level ? { level, text: event.args.map(remoteObjectText).join(" ") } : undefined;
  }
  if (method === "Runtime.exceptionThrown") {
    const details = Option.getOrUndefined(decodeExceptionThrown(params))?.exceptionDetails;
    return details
      ? { level: "error", text: details.exception?.description ?? details.text }
      : undefined;
  }
  if (method === "Log.entryAdded") {
    const entry = Option.getOrUndefined(decodeLogEntryAdded(params))?.entry;
    return entry && (entry.level === "error" || entry.level === "warning")
      ? { level: entry.level, text: entry.url ? `${entry.text} ${entry.url}` : entry.text }
      : undefined;
  }
  return undefined;
};

// Wait for fonts and two paint frames to capture late layout.
const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
// scrollHeight is at least viewport height; use the root box for shorter pages.
const MEASURE_EXPRESSION =
  "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";

const Ignored = Schema.Unknown;
const Navigation = Schema.Struct({ errorText: Schema.optional(Schema.String) });
const Measured = Schema.Struct({ result: Schema.Struct({ value: Schema.Finite }) });

const unexpectedResult = (method: string, cause: unknown) =>
  new HtmlRenderBrowserError({ reason: `${method} returned an unexpected result`, cause });

// Effect's spawner names the signal that ended a child only in its error message.
const EXIT_SIGNAL = /signal: '(SIG[A-Z0-9]+)'/;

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

// CDP pipe uses fd 3 in, fd 4 out and NUL-delimited JSON.
const launchBrowser = Effect.fnUntraced(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly proxy?: PageProxy | undefined;
  readonly profileDirectory: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        input.executable,
        [
          "--headless=new",
          "--remote-debugging-pipe",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--hide-scrollbars",
          "--mute-audio",
          "--block-new-web-contents",
          ...(input.proxy === undefined ? NO_NETWORK_ARGS : proxiedNetworkArgs(input.proxy.port)),
          ...(input.noSandbox ? ["--no-sandbox"] : []),
          `--user-data-dir=${input.profileDirectory}`,
          "about:blank",
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
          additionalFds: {
            fd3: { type: "input", stream: Stream.fromQueue(outgoing) },
            fd4: { type: "output" },
          },
        },
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
      ),
      // Node throws some spawn errors synchronously, such as `spawn UNKNOWN`
      // when policy blocks the executable; `mapError` cannot catch those.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
        ),
      ),
    );

  let stderrTail = "";
  const stderrReader = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + text).slice(-2_048);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const pending = new Map<
    number,
    { readonly method: string; readonly reply: Deferred.Deferred<unknown, BrowserFailure> }
  >();
  const pages = new Map<string, Parameters<OpenCdpPage>[0]>();
  const disconnection = yield* Deferred.make<never, BrowserFailure>();
  let disconnected: BrowserFailure | undefined;
  let nextId = 0;

  const post = (method: string, params: Record<string, unknown>, sessionId?: string) =>
    Queue.offer(
      outgoing,
      new TextEncoder().encode(
        `${encodeCdpCommand({ id: ++nextId, method, params, sessionId })}\0`,
      ),
    ).pipe(Effect.asVoid);

  // Queue shared body bytes between JSON halves to avoid copies across capture widths.
  const fulfillPage = (sessionId: string, requestId: string, body: Uint8Array) =>
    Queue.offerAll(outgoing, [
      textEncoder.encode(
        `{"id":${++nextId},"sessionId":${JSON.stringify(sessionId)},"method":"Fetch.fulfillRequest","params":{"requestId":${JSON.stringify(requestId)},"responseCode":200,"responseHeaders":[{"name":"Content-Type","value":"text/html; charset=utf-8"}],"body":"`,
      ),
      body,
      textEncoder.encode('"}}\0'),
    ]).pipe(Effect.asVoid);

  // Incoming messages share the session span; frame acknowledgements are frequent.
  const receive = Effect.fnUntraced(function* (raw: string) {
    const message = Option.getOrUndefined(decodeCdpMessage(raw));
    if (message?.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (!waiter) return yield* Effect.void;
      return yield* message.error
        ? Deferred.fail(
            waiter.reply,
            new HtmlRenderBrowserError({
              reason: `${waiter.method} failed`,
              cause: message.error.message,
            }),
          )
        : Deferred.succeed(waiter.reply, message.result);
    }
    const onEvent = message?.sessionId === undefined ? undefined : pages.get(message.sessionId);
    return yield* onEvent && message?.method
      ? onEvent(message.method, message.params)
      : Effect.void;
  });

  // Startup aborts close the pipe; let stderr drain to recover the reason.
  const disconnect = Effect.gen(function* () {
    yield* Fiber.await(stderrReader).pipe(Effect.timeout("1 second"), Effect.ignore);
    const exit = yield* child.exitCode.pipe(
      Effect.map((code): { exitCode?: number; signal?: string; cause?: unknown } => ({
        exitCode: code,
      })),
      Effect.catch((error) => {
        const signal = EXIT_SIGNAL.exec(String(error.cause))?.[1];
        return Effect.succeed(signal === undefined ? { cause: error } : { signal, cause: error });
      }),
      Effect.timeoutOption("1 second"),
    );
    const error = new HtmlRenderBrowserError({
      reason: "the browser exited unexpectedly",
      output: stderrTail,
      ...Option.getOrElse(exit, () => ({})),
    });
    disconnected = error;
    const waiters = [...pending.values()];
    pending.clear();
    yield* Effect.forEach(waiters, ({ reply }) => Deferred.fail(reply, error), { discard: true });
    yield* Deferred.fail(disconnection, error);
  });

  // Chunks may split messages; screenshot replies span many chunks.
  let partial: Array<string> = [];
  yield* child.getOutputFd(4).pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => {
      const complete: Array<string> = [];
      let start = 0;
      for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", start)) {
        partial.push(text.slice(start, end));
        complete.push(partial.join(""));
        partial = [];
        start = end + 1;
      }
      if (start < text.length) partial.push(text.slice(start));
      return Effect.forEach(complete, receive, { discard: true });
    }),
    Effect.ignore,
    Effect.andThen(disconnect),
    Effect.forkScoped,
  );

  // Signals can miss a confined browser (AppArmor in LXC), so ask it to quit first.
  // Runs before the spawn's release, which still signals a browser that stays up.
  yield* Effect.addFinalizer(() =>
    disconnected
      ? Effect.void
      : post("Browser.close", {}).pipe(
          Effect.andThen(child.exitCode),
          Effect.timeout("2 seconds"),
          Effect.ignore,
        ),
  );

  const send = Effect.fn("headlessChrome.send")(function* <A>(
    method: string,
    params: Record<string, unknown>,
    result: Schema.Decoder<A>,
    sessionId?: string,
  ) {
    if (disconnected) return yield* disconnected;
    const id = ++nextId;
    const reply = yield* Deferred.make<unknown, BrowserFailure>();
    pending.set(id, { method, reply });
    const message = encodeCdpCommand({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    yield* Queue.offer(outgoing, new TextEncoder().encode(`${message}\0`));
    return yield* Deferred.await(reply).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(result)),
      Effect.mapError((error) =>
        error._tag === "HtmlRenderBrowserError" ? error : unexpectedResult(method, error),
      ),
    );
  });

  // Chrome's default context can stall Fetch interception during navigation.
  const { browserContextId } = yield* send(
    "Target.createBrowserContext",
    {},
    Schema.Struct({ browserContextId: Schema.String }),
  );

  const openPage: OpenCdpPage = Effect.fnUntraced(function* (onEvent) {
    const { targetId } = yield* send(
      "Target.createTarget",
      { url: "about:blank", browserContextId },
      Schema.Struct({ targetId: Schema.String }),
    );
    yield* Effect.addFinalizer(() =>
      send("Target.closeTarget", { targetId }, Ignored).pipe(
        Effect.timeout("2 seconds"),
        Effect.ignore,
      ),
    );
    const { sessionId } = yield* Effect.acquireRelease(
      send(
        "Target.attachToTarget",
        { targetId, flatten: true },
        Schema.Struct({ sessionId: Schema.String }),
      ).pipe(Effect.tap(({ sessionId }) => Effect.sync(() => pages.set(sessionId, onEvent)))),
      ({ sessionId }) => Effect.sync(() => pages.delete(sessionId)),
    );
    return {
      // A page target's id is its main frame's id.
      mainFrameId: targetId,
      send: (method, params) => send(method, params, Ignored, sessionId),
      post: (method, params) => post(method, params, sessionId),
      fulfill: (requestId, body) => fulfillPage(sessionId, requestId, body),
      lost: Deferred.await(disconnection),
    };
  });

  return openPage;
});

/** Sets up an open page to show T3's page and nothing else in its main frame. */
const preparePage = Effect.fnUntraced(function* (
  open: OpenCdpPage,
  width: number,
  appearance: ThemeAppearance,
  proxy: PageProxy | undefined,
) {
  let body: Uint8Array | undefined;
  let loaded: Deferred.Deferred<void> | undefined;
  const consoleMessages: Array<ConsoleMessage> = [];
  let omittedConsoleMessages = 0;
  let triedNetwork = false;

  const onEvent = Effect.fnUntraced(function* (method: string, params: unknown) {
    if (method === "Page.loadEventFired") {
      return yield* loaded ? Deferred.succeed(loaded, undefined) : Effect.void;
    }
    if (method === "Fetch.requestPaused") {
      const paused = Option.getOrUndefined(decodeRequestPaused(params));
      if (!paused) return yield* Effect.void;
      const url = paused.request.url.split("#", 1)[0]!;
      if (url === PAGE_URL && body !== undefined) {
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
    if (!message) return yield* Effect.void;
    if (message.text.includes(NO_NETWORK_ERROR)) triedNetwork = true;
    if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
      omittedConsoleMessages += 1;
      return yield* Effect.void;
    }
    consoleMessages.push({
      level: message.level,
      text: clipConsoleText(message.text.replaceAll(PAGE_URL, PAGE_NAME)),
    });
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
    load: Effect.fnUntraced(function* (pageBody: Uint8Array, urlFragment: string) {
      body = pageBody;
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
    consoleMessages: (): ReadonlyArray<ConsoleMessage> => [
      ...consoleMessages,
      ...(omittedConsoleMessages === 0
        ? []
        : [
            {
              level: "warning" as const,
              text: `${omittedConsoleMessages} more console messages were omitted.`,
            },
          ]),
      ...(triedNetwork ? [{ level: "warning" as const, text: NO_NETWORK_NOTE }] : []),
      ...(proxy !== undefined && proxy.blocked.size > 0
        ? [{ level: "warning" as const, text: blockedHostsNote(proxy.blocked) }]
        : []),
    ],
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
export const captureWith = Effect.fn("headlessChrome.captureWith")(function* (
  open: OpenCdpPage,
  input: CaptureInput,
) {
  const page = yield* preparePage(open, input.width, input.appearance, input.proxy);
  const contentHeight = yield* page.load(pageBody(input.html), input.urlFragment);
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
export const measureWith = Effect.fn("headlessChrome.measureWith")(function* (
  open: OpenCdpPage,
  input: MeasureInput,
) {
  const body = pageBody(input.html);
  return yield* Effect.forEach(
    input.widths,
    (width) =>
      preparePage(open, width, "dark", undefined).pipe(
        Effect.flatMap((page) => page.load(body, input.urlFragment)),
        Effect.scoped,
        Effect.map((height) => [width, height] as const),
      ),
    { concurrency: MEASURE_CONCURRENCY },
  );
});

const scratchDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "t3-html-preview-" }),
    (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "a temporary directory could not be created", cause }),
    ),
  );
});

interface BrowserLaunch {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly proxy?: PageProxy | undefined;
}

const launchScratchBrowser = Effect.fnUntraced(function* (input: BrowserLaunch) {
  const path = yield* Path.Path;
  const directory = yield* scratchDirectory;
  return yield* launchBrowser({
    executable: input.executable,
    noSandbox: input.noSandbox,
    proxy: input.proxy,
    profileDirectory: path.join(directory, "profile"),
  });
});

export const captureHtmlScreenshot = Effect.fn("headlessChrome.captureHtmlScreenshot")(
  function* (input: BrowserLaunch & CaptureInput) {
    return yield* captureWith(yield* launchScratchBrowser(input), input);
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CAPTURE_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new HtmlRenderBrowserError({
          reason: `the page did not finish loading within ${CAPTURE_TIMEOUT}`,
        }),
      ),
  }),
);

export const measureHtmlHeights = Effect.fn("headlessChrome.measureHtmlHeights")(function* (
  input: BrowserLaunch & MeasureInput,
) {
  return yield* measureWith(yield* launchScratchBrowser(input), input);
}, Effect.scoped);
