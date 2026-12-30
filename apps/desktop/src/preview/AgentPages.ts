/**
 * Draws agents' HTML pages for the server in hidden views (docs/internals/05_remote.md). The page is
 * hostile and the server isn't trusted either: it names the page, its proxy and its hosts, and
 * everything that holds the page is set here.
 */
import type { DesktopBrowserCommand, DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
import {
  capturePrepared,
  HtmlRenderBrowserError,
  MEASURE_EXPRESSION,
  measurePrepared,
  PAGE_TEXT_EXPRESSION,
  PAGE_URL,
  pageConsole,
  type PreparePage,
  readPageText,
  SETTLE_EXPRESSION,
  VIEWPORT_HEIGHT,
} from "@t3tools/shared/htmlPageDrawing";
import { guardHtmlPage } from "@t3tools/shared/htmlPageGuard";
import { pageNetworkHeaders } from "@t3tools/shared/pageNetwork";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import { installConnectionAllowlistCrashGuard } from "../electron/ConnectionAllowlistCrash.ts";
import { addPageConsole, PAGE_CONSOLE_SCRIPT, READ_PAGE_CONSOLE } from "./agentPageConsole.ts";

type PageRequest = Extract<DesktopBrowserCommand, { readonly type: "drawPage" | "measurePage" }>;
type PageAnswer = Extract<
  DesktopBrowserEvent,
  { readonly type: "pageDrawn" | "pageMeasured" | "pageFailed" }
>;

// Below what the server waits (DesktopBrowserChannel.ts), so it gets the reason.
const PAGE_TIMEOUT = "20 seconds";
const MAX_CONCURRENT_PAGES = 2;
const MAX_KNOWN_PAGES = 8;

/** As headless Chrome's NO_NETWORK_ARGS: a proxy that never resolves, for loopback too. */
const NO_PROXY = "socks5://no-network.invalid:1";
/** As served to the reader, less the windows and downloads. Dialogs would show on the user's screen. */
const PAGE_SANDBOX = "sandbox allow-scripts allow-forms";

/** The page's only policy without network. A refusal in the page costs main nothing. */
const OFFLINE_POLICY =
  "default-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:; object-src 'none'; form-action 'none'";
const ERR_ABORTED = -3;
/** Any world but the page's and Electron's own. */
const READER_WORLD = 1_000;

interface PageNetwork {
  readonly proxyRules: string;
  readonly headers: Headers;
}

const pageNetwork = (network: PageRequest["network"]): PageNetwork => {
  const allowed = network === undefined ? null : pageNetworkHeaders(network.allowlist);
  const online = network !== undefined && allowed !== null;
  return {
    proxyRules: online ? `http://127.0.0.1:${network.port}` : NO_PROXY,
    headers: new Headers([
      ["Content-Type", "text/html; charset=utf-8"],
      ["Content-Security-Policy", PAGE_SANDBOX],
      ["Content-Security-Policy", online ? allowed.contentPolicy : OFFLINE_POLICY],
      // Stops the name lookups that no proxy sees. It needs the page guard.
      ["Connection-Allowlist", online ? allowed.connectionAllowlist : "(response-origin)"],
    ]),
  };
};

const failed = (reason: string) => (cause: unknown) =>
  new HtmlRenderBrowserError({ reason, cause });

interface PageSession {
  readonly session: Electron.Session;
  /** What it serves as the page. */
  page: (() => Response) | undefined;
}

const makeSession = (index: number): PageSession => {
  const session = Electron.session.fromPartition(`agent-page:${index}`, { cache: false });
  const pageSession: PageSession = { session, page: undefined };
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on("will-download", (event) => event.preventDefault());
  installConnectionAllowlistCrashGuard(session);
  // Every plain HTTP address, so none reaches the network.
  session.protocol.handle("http", ({ url, method }) =>
    url.split("#", 1)[0] === PAGE_URL && method === "GET" && pageSession.page !== undefined
      ? pageSession.page()
      : new Response(null, { status: 403 }),
  );
  return pageSession;
};

const decodeScreenshot = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.String }));

/**
 * Opens a hidden view. Its page's text must not reach main unbounded: an event with 500 MB takes main
 * to 2.5 GB and freezes the app's window. So no CDP domain is enabled, not even `Page`, whose events
 * carry addresses and frame names, and nothing is evaluated in the page's own world.
 */
const prepareView = (session: Electron.Session): PreparePage =>
  Effect.fnUntraced(function* (width, appearance, proxy) {
    const lost = yield* Deferred.make<never, HtmlRenderBrowserError>();
    // A view without a window: the app's window handling never sees it. Without `offscreen`,
    // `Page.captureScreenshot` never answers.
    const view = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          new Electron.WebContentsView({
            webPreferences: {
              session,
              offscreen: true,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webviewTag: false,
              // Headless Chrome has none either, and it would reach the unsandboxed GPU process.
              webgl: false,
              spellcheck: false,
              disableDialogs: true,
              backgroundThrottling: false,
            },
          }),
        catch: failed("the hidden view could not be opened"),
      }),
      ({ webContents }) =>
        Effect.sync(() => {
          // Already undefined once Electron has destroyed them.
          if (webContents?.isDestroyed() === false) {
            webContents.close({ waitForBeforeUnload: false });
          }
        }),
    );
    const contents = view.webContents;
    const lose = (reason: string) =>
      Deferred.doneUnsafe(lost, Effect.fail(new HtmlRenderBrowserError({ reason })));
    contents.once("render-process-gone", () => lose("the page crashed"));
    contents.once("destroyed", () => lose("the hidden view closed"));
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    // The page's own navigations: `loadURL` doesn't fire this.
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) event.preventDefault();
    });

    const ask = <A>(reason: string, run: () => Promise<A>) =>
      Effect.raceFirst(
        Effect.tryPromise({ try: run, catch: failed(reason) }).pipe(
          // A crash can end the call before its event says so.
          Effect.catch((error) => Effect.delay(Effect.fail(error), "200 millis")),
        ),
        Deferred.await(lost),
      );
    const cdp = contents.debugger;
    const send = (method: string, params: Record<string, unknown>) =>
      ask(`${method} failed`, () => cdp.sendCommand(method, params) as Promise<unknown>);
    const evaluate = (code: string) =>
      ask(
        "the page could not be read",
        () =>
          contents.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code }]) as Promise<unknown>,
      );

    // The debugger answers nothing on a view that never had a page.
    yield* ask("the hidden view could not be opened", () => contents.loadURL("about:blank"));
    yield* Effect.try({
      try: () => cdp.attach("1.3"),
      catch: failed("the hidden view could not be driven"),
    });
    cdp.once("detach", () => lose("the hidden view's debugger detached"));
    yield* send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: appearance }],
    });
    yield* send("Emulation.setDeviceMetricsOverride", {
      width,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const pageLog = pageConsole(proxy);
    return {
      load: Effect.fnUntraced(function* (urlFragment) {
        yield* ask("the page could not be opened", () =>
          contents.loadURL(`${PAGE_URL}${urlFragment}`).catch((cause) => {
            // The page tried to leave while it loaded. It is still there.
            if (cause?.errno !== ERR_ABORTED) throw cause;
          }),
        );
        const height = yield* evaluate(`${SETTLE_EXPRESSION}.then(() => +${MEASURE_EXPRESSION})`);
        if (typeof height !== "number" || !Number.isFinite(height)) {
          return yield* new HtmlRenderBrowserError({ reason: "the page has no height" });
        }
        return Math.max(0, Math.ceil(height));
      }),
      text: readPageText(evaluate(PAGE_TEXT_EXPRESSION)),
      screenshot: Effect.fnUntraced(function* (height) {
        const image = yield* send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
        }).pipe(
          Effect.flatMap((result) =>
            decodeScreenshot(result).pipe(
              Effect.mapError(failed("the page could not be captured")),
            ),
          ),
        );
        addPageConsole(yield* evaluate(READ_PAGE_CONSOLE), pageLog);
        return image.data;
      }),
      consoleMessages: pageLog.messages,
    };
  });

export const makeAgentPages = Effect.fn("AgentPages.make")(function* (
  answer: (event: PageAnswer) => void,
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const pages = yield* Semaphore.make(MAX_CONCURRENT_PAGES);
  // Electron never frees a session, about 0.6 MB each, so there is one per page drawn at a time,
  // whichever thread it is for. Each is emptied before every page.
  let made = 0;
  const free: Array<PageSession> = [];
  const takeSession = Effect.sync(() => free.pop() ?? makeSession(made++));
  const known = new Map<string, Fiber.Fiber<void>>();

  const draw = Effect.fnUntraced(function* (request: PageRequest, pageSession: PageSession) {
    const { session } = pageSession;
    const network = pageNetwork(request.network);
    yield* Effect.tryPromise({
      try: async () => {
        await session.setProxy({
          mode: "fixed_servers",
          proxyRules: network.proxyRules,
          proxyBypassRules: "<-loopback>",
        });
        await session.clearData();
        await session.clearAuthCache();
        await session.clearHostResolverCache();
        await session.closeAllConnections();
      },
      catch: failed("the hidden view's session could not be prepared"),
    });
    const html = guardHtmlPage(new TextEncoder().encode(request.html), PAGE_CONSOLE_SCRIPT);
    pageSession.page = () => new Response(html, { headers: network.headers });
    const prepare = prepareView(session);
    const { requestId, urlFragment } = request;
    if (request.type === "measurePage") {
      const { widths } = request;
      const measured = yield* measurePrepared(prepare, { widths, urlFragment });
      return { type: "pageMeasured", requestId, ...measured } as const;
    }
    const drawn = yield* capturePrepared(prepare, {
      width: request.width,
      appearance: request.appearance,
      urlFragment,
      // The driver collects the refused hosts itself: the headers stop them before the proxy.
      ...(request.network === undefined
        ? {}
        : { proxy: { port: request.network.port, blocked: new Set<string>() } }),
    });
    return { type: "pageDrawn", requestId, ...drawn } as const;
  });

  const start = (request: PageRequest) => {
    const { requestId } = request;
    if (known.has(requestId)) return;
    if (known.size >= MAX_KNOWN_PAGES) {
      answer({ type: "pageFailed", requestId, reason: "too many pages are being drawn" });
      return;
    }
    const drawing = Effect.acquireUseRelease(
      takeSession,
      (session) =>
        draw(request, session).pipe(
          Effect.timeoutOrElse({
            duration: PAGE_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new HtmlRenderBrowserError({
                  reason: `the page did not finish loading within ${PAGE_TIMEOUT}`,
                }),
              ),
          }),
        ),
      (session) => Effect.sync(() => free.push(session)),
    ).pipe(
      pages.withPermits(1),
      Effect.catchTags({
        HtmlRenderBrowserError: ({ reason }) =>
          Effect.succeed({ type: "pageFailed", requestId, reason } as const),
      }),
      Effect.tap((event) => Effect.sync(() => answer(event))),
      Effect.catchCause((cause) => Effect.logWarning("Could not draw an agent's page.", { cause })),
      Effect.asVoid,
      Effect.ensuring(Effect.sync(() => known.delete(requestId))),
    );
    known.set(requestId, runFork(Effect.yieldNow.pipe(Effect.andThen(drawing))));
  };

  const cancel = (requestId: string) => {
    const fiber = known.get(requestId);
    if (fiber) runFork(Fiber.interrupt(fiber));
  };

  return {
    start,
    cancel,
    /** The server that asked has gone. */
    cancelAll: () => {
      for (const requestId of known.keys()) cancel(requestId);
    },
  };
});
