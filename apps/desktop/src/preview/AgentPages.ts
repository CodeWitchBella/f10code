/**
 * Draws agents' HTML pages for the server in hidden views (docs/internals/05_remote.md). The page is
 * hostile and the server isn't trusted either: it names the page, its proxy and its hosts, and
 * everything that holds the page is set here.
 */
import type { DesktopBrowserCommand, DesktopBrowserEvent } from "@t3tools/contracts";
import {
  captureWith,
  HtmlRenderBrowserError,
  measureWith,
  type OpenCdpPage,
} from "@t3tools/shared/htmlPageDrawing";
import { guardHtmlPage } from "@t3tools/shared/htmlPageGuard";
import { pageNetworkHeaders } from "@t3tools/shared/pageNetwork";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import { installConnectionAllowlistCrashGuard } from "../electron/ConnectionAllowlistCrash.ts";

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

interface PageNetwork {
  readonly proxyRules: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

const pageNetwork = (network: PageRequest["network"]): PageNetwork => {
  const allowed = network === undefined ? null : pageNetworkHeaders(network.allowlist);
  const online = network !== undefined && allowed !== null;
  return {
    proxyRules: online ? `http://127.0.0.1:${network.port}` : NO_PROXY,
    headers: [
      { name: "Content-Type", value: "text/html; charset=utf-8" },
      { name: "Content-Security-Policy", value: PAGE_SANDBOX },
      ...(online ? [{ name: "Content-Security-Policy", value: allowed.contentPolicy }] : []),
      // Stops the name lookups that no proxy sees. It needs the page guard.
      {
        name: "Connection-Allowlist",
        value: online ? allowed.connectionAllowlist : "(response-origin)",
      },
    ],
  };
};

const failed = (reason: string) => (cause: unknown) =>
  new HtmlRenderBrowserError({ reason, cause });

const makeSession = (threadId: string) => {
  const session = Electron.session.fromPartition(`agent-page:${threadId}`, { cache: false });
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on("will-download", (event) => event.preventDefault());
  installConnectionAllowlistCrashGuard(session);
  return session;
};

const openView = (session: Electron.Session, network: PageNetwork): OpenCdpPage =>
  Effect.fnUntraced(function* (onEvent) {
    const lost = yield* Deferred.make<never, HtmlRenderBrowserError>();
    const events = yield* Queue.unbounded<readonly [method: string, params: unknown]>();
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
    // The page's own navigations; the driver's go through the debugger and don't fire this.
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) event.preventDefault();
    });

    const cdp = contents.debugger;
    const send = (method: string, params: Record<string, unknown>) =>
      Effect.raceFirst(
        Effect.tryPromise({
          try: () => cdp.sendCommand(method, params) as Promise<unknown>,
          catch: failed(`${method} failed`),
        }),
        Deferred.await(lost),
      );
    const scope = yield* Effect.scope;
    const post = (method: string, params: Record<string, unknown>) =>
      send(method, params).pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid);

    // The debugger answers nothing on a view that never had a page.
    yield* Effect.tryPromise({
      try: () => contents.loadURL("about:blank"),
      catch: failed("the hidden view could not be opened"),
    });
    yield* Effect.try({
      try: () => cdp.attach("1.3"),
      catch: failed("the hidden view could not be driven"),
    });
    cdp.once("detach", () => lose("the hidden view's debugger detached"));
    cdp.on("message", (_event, method, params, sessionId) => {
      if (!sessionId) Queue.offerUnsafe(events, [method, params]);
    });
    yield* Queue.take(events).pipe(
      Effect.flatMap(([method, params]) => onEvent(method, params)),
      Effect.forever,
      Effect.forkScoped,
    );
    const { frameTree } = (yield* send("Page.getFrameTree", {})) as {
      readonly frameTree: { readonly frame: { readonly id: string } };
    };
    return {
      mainFrameId: frameTree.frame.id,
      send,
      post,
      fulfill: (requestId, body) =>
        post("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: network.headers,
          body: Buffer.from(body).toString("latin1"),
        }),
      lost: Deferred.await(lost),
    };
  });

export const makeAgentPages = Effect.fn("AgentPages.make")(function* (
  answer: (event: PageAnswer) => void,
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const pages = yield* Semaphore.make(MAX_CONCURRENT_PAGES);
  // Electron never frees a session, about 0.6 MB each, so a thread keeps one, emptied for every page.
  const threads = new Map<
    string,
    { readonly session: Electron.Session; readonly turn: Semaphore.Semaphore }
  >();
  const known = new Map<string, Fiber.Fiber<void>>();

  const threadOf = (threadId: string) => {
    const thread = threads.get(threadId) ?? {
      session: makeSession(threadId),
      turn: Semaphore.makeUnsafe(1),
    };
    threads.set(threadId, thread);
    return thread;
  };

  const draw = Effect.fnUntraced(function* (request: PageRequest, session: Electron.Session) {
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
    const open = openView(session, network);
    const html = new TextDecoder().decode(guardHtmlPage(new TextEncoder().encode(request.html)));
    const { requestId, urlFragment } = request;
    if (request.type === "measurePage") {
      const { widths } = request;
      const heights = yield* measureWith(open, { html, widths, urlFragment });
      return { type: "pageMeasured", requestId, heights } as const;
    }
    const drawn = yield* captureWith(open, {
      html,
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
    const { requestId, threadId } = request;
    if (known.has(requestId)) return;
    if (known.size >= MAX_KNOWN_PAGES) {
      answer({ type: "pageFailed", requestId, reason: "too many pages are being drawn" });
      return;
    }
    const drawing = Effect.suspend(() => {
      const thread = threadOf(threadId);
      return draw(request, thread.session).pipe(
        Effect.timeoutOrElse({
          duration: PAGE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HtmlRenderBrowserError({
                reason: `the page did not finish loading within ${PAGE_TIMEOUT}`,
              }),
            ),
        }),
        pages.withPermits(1),
        thread.turn.withPermits(1),
      );
    }).pipe(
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
