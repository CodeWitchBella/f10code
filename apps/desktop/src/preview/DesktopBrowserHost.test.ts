// oxlint-disable effecttsgo/node-builtin-import -- Emitters stand in for Electron, and one test plants files.
import { describe, expect, it } from "@effect/vitest";
import { DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeScreenshotReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Number, result: Schema.Struct({ data: Schema.String }) }),
  ),
);
const decodeCdpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.optional(Schema.Struct({ message: Schema.String })) }),
  ),
);
const decodeCdpMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.optional(Schema.String),
      sessionId: Schema.optional(Schema.String),
    }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };

/** A host whose client already draws `key` at full detail, so its screenshots go out at once. */
const makeDrawnHost = Effect.tap(DesktopBrowserHost.make(null), (host) =>
  Effect.sync(() => host.setCaptureDrawn(key, true)),
);
/** Sends a page command whose id the fake debugger records as it receives it. */
const command = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  id: number,
  method: string,
) =>
  host.handleCommandLine(
    encodeJson({
      type: "cdp",
      ...key,
      message: encodeJson({ id, method, params: { id }, sessionId: "t3-preview-page" }),
    }),
  );

const makeDebuggee = (
  options: {
    readonly deferFocus?: boolean;
    /** The guest is still loading its first page. */
    readonly loading?: boolean;
    /** Like a guest of a hidden window: it answers a capture only once Electron captures it. */
    readonly drawsOnlyWhenCaptured?: () => boolean;
    /** Electron's capture of this guest never settles. */
    readonly capturesStall?: () => boolean;
    readonly refuse?: (method: string, sessionId: string | undefined) => boolean;
    /** Answers a command at once with this value, unless it returns undefined. */
    readonly answer?: (
      method: string,
      sessionId: string | undefined,
      params: Record<string, unknown>,
    ) => unknown;
    /** What the guest shows, read on each ask. */
    readonly page?: { readonly url: string; readonly committed?: string | undefined };
  } = {},
) => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const focusChanges: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const methods: Array<string> = [];
  const sessionIds: Array<string | undefined> = [];
  const rejects: Array<() => void> = [];
  const sendWaiters: Array<() => void> = [];
  const focusEmulation: Array<boolean> = [];
  const focusEmulationCalls: Array<{
    readonly enabled: boolean;
    readonly sessionId: string | undefined;
  }> = [];
  let debuggerAttached = true;
  const debuggee = Object.assign(emitter, {
    isAttached: () => debuggerAttached,
    detach: () => {
      debuggerAttached = false;
    },
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          focusEmulationCalls.push({ enabled: params?.enabled === true, sessionId });
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        const answer = options.answer?.(method, sessionId, params ?? {});
        if (answer !== undefined) {
          resolve(answer);
          return;
        }
        sent.push(params?.id);
        methods.push(method);
        sessionIds.push(sessionId);
        rejects.push(() => reject(new Error("Refused")));
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  let destroyed = false;
  let nativeCaptures = 0;
  let reloads = 0;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    reload: () => {
      reloads += 1;
    },
    capturePage: () => {
      nativeCaptures += 1;
      if (options.capturesStall?.()) return new Promise(() => {});
      if (options.drawsOnlyWhenCaptured?.()) pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve({});
    },
    getURL: () => options.page?.url ?? "http://localhost/",
    mainFrame: {
      get url() {
        return options.page?.committed ?? options.page?.url ?? "http://localhost/";
      },
    },
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
    isLoadingMainFrame: () => options.loading === true,
    isDestroyed: () => destroyed,
  });
  return {
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit: (method: string, params: unknown) => emitter.emit("message", {}, method, params, ""),
    navigate: () => webContents.emit("did-navigate"),
    startNavigation: (url: string) =>
      webContents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }),
    /** Whether Electron's own debugger, with the scripts it was given, is still on the guest. */
    debuggerAttached: () => debuggerAttached,
    reloads: () => reloads,
    /** The page's unsaved-changes guard blocks an unload, as Electron reports it; true if let through. */
    blockUnload: () => {
      let prevented = false;
      emitter.emit("message", {}, "Page.javascriptDialogOpening", { type: "beforeunload" }, "");
      webContents.emit("will-prevent-unload", {
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      emitter.emit("message", {}, "Page.javascriptDialogClosed", { result: prevented }, "");
      return prevented;
    },
    domReady: () => webContents.emit("dom-ready"),
    destroy: () => {
      destroyed = true;
    },
    failLoad: (code: number) =>
      webContents.emit("did-fail-load", {}, code, "Failed", "http://localhost/", true),
    /** Ids of the commands the debugger received, in order. */
    sent,
    /** Methods of the same commands, in order. */
    methods,
    /** Sessions of the same commands, in order; undefined for the page. */
    sessionIds,
    /** Refuses the pending command the debugger received with this id. */
    refuse: (id: number) => rejects[sent.indexOf(id)]?.(),
    focusEmulation,
    focusEmulationCalls,
    nativeCaptures: () => nativeCaptures,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
    settleFocus: () => focusChanges.splice(0).forEach((resolve) => resolve()),
  };
};

/** Commands wait behind a focus emulation change; it settles within a macrotask. */
// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const takeEvents = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], count: number) =>
  host.events.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((lines) => lines.map((line) => decodeEvent(new TextDecoder().decode(line)))),
  );

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay. Screencast frames
 * go to `frames` by the session they were sent to.
 */
const watchReplies = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  frames: Array<string | undefined> = [],
  downloads: string[] = [],
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) => {
        if (event.type !== "cdp") return Effect.void;
        const { id, method, sessionId } = decodeCdpMessage(event.message);
        if (id !== undefined) return Queue.offer(replies, id);
        if (method === "Page.screencastFrame") frames.push(sessionId);
        if (method === "Browser.downloadProgress") downloads.push(event.message);
        return Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

const enableDownloadEvents = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  replies: Queue.Queue<number>,
) =>
  Effect.gen(function* () {
    for (const [id, method, params] of [
      [1, "Target.setAutoAttach", {}],
      [
        2,
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: "/srv/downloads", eventsEnabled: true },
      ],
    ] as const) {
      yield* host.handleCommandLine(
        encodeJson({ type: "cdp", ...key, message: encodeJson({ id, method, params }) }),
      );
      expect(yield* Queue.take(replies)).toBe(id);
    }
  });

/** Whether the client should paint the guest, each time that changes. */
const watchPainting = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const painting: Array<boolean> = [];
    yield* host.painting.pipe(
      Stream.runForEach(({ active }) => Effect.sync(() => painting.push(active))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return painting;
  });

/** The viewer sizes the host hands the renderer, each time one changes. */
const watchViewerSizes = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const sizes: Array<string | null> = [];
    yield* host.viewerSizes.pipe(
      Stream.runForEach(({ size }) =>
        Effect.sync(() => sizes.push(size && `${size.width}x${size.height}`)),
      ),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return sizes;
  });

describe("DesktopBrowserHost", () => {
  it.effect("announces tabs already attached to a backend that starts later", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      host.attach(key, makeDebuggee().tab);

      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
    }),
  );

  it.effect("announces a guest still loading its first page only once that page is up", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const loading = makeDebuggee({ loading: true });
      const other = { ...key, tabId: "tab-2" };
      const reader = yield* takeEvents(host, 3).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.attach(key, loading.tab);
      host.setShown(key, true);
      host.attach(other, makeDebuggee().tab);
      loading.domReady();

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...other },
        { type: "attached", ...key },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect(
    "re-sends shown and recording to a backend that starts later and when a tab attaches again",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        host.attach(key, makeDebuggee().tab);
        host.setShown(key, false);
        host.setRecording(key, true);
        const reader = yield* takeEvents(host, 8).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.detach(key);
        host.attach(key, makeDebuggee().tab);
        host.setRecording(key, false);

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...key },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "detached", ...key },
          { type: "attached", ...key },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "recording", ...key, recording: false },
        ]);
      }),
  );

  it.effect(
    "hands the renderer the viewer size until the server lets go, exits, or the guest goes",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make(null);
        const sizes = yield* watchViewerSizes(host);
        const backend = yield* host.events.pipe(Stream.runDrain, Effect.forkScoped);
        yield* Effect.yieldNow;
        host.attach(key, makeDebuggee().tab);
        const viewerSize = (size: { width: number; height: number } | null) =>
          host.handleCommandLine(encodeJson({ type: "viewerSize", ...key, size }));

        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1000, height: 700 });
        yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
        yield* viewerSize({ width: 800, height: 600 });
        yield* Fiber.interrupt(backend);
        yield* viewerSize({ width: 700, height: 500 });
        host.detach(key);
        yield* Effect.yieldNow;

        expect(sizes).toEqual(["1200x900", "1000x700", null, "800x600", null, "700x500", null]);
      }),
  );

  it.effect("drops replies from a relay the server released", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      const command = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* command(1, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(2, "DOM.enable");
      yield* settle;
      debuggee.release();
      const [, reply] = yield* Fiber.join(reader);

      expect(reply).toMatchObject({ type: "cdp" });
      expect(decodeCdpReply((reply as { message: string }).message).id).toBe(2);
    }),
  );

  it.effect("flattens PNG screenshots onto white and leaves JPEG ones alone", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        answer: (method) =>
          method === "Page.captureScreenshot" ? { data: "captured" } : undefined,
      });
      host.attach(key, { ...debuggee.tab, flattenScreenshot: (data) => `flattened ${data}` });
      const reader = yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.filter((event) => event.type === "cdp"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );

      yield* Effect.yieldNow;
      const screenshot = (id: number, params: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Page.captureScreenshot",
              params,
              sessionId: "t3-preview-page",
            }),
          }),
        );
      yield* screenshot(1, { format: "png" });
      yield* screenshot(2, {});
      yield* screenshot(3, { format: "jpeg", quality: 80 });
      const replies = (yield* Fiber.join(reader)).map((event) =>
        decodeScreenshotReply((event as { message: string }).message),
      );

      expect(replies).toEqual([
        { id: 1, result: { data: "flattened captured" } },
        { id: 2, result: { data: "flattened captured" } },
        { id: 3, result: { data: "captured" } },
      ]);
    }),
  );

  it.effect("sends a page one screenshot at a time", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "DOM.enable");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 3]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 3, 2]);
    }),
  );

  it.effect(
    "sends a screenshot once the client draws the guest at full detail, or soon after",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make(null);
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);

        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([]);
        host.setCaptureDrawn(key, true);
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(replies)).toBe(1);

        // A client that never draws, such as a hidden window, only delays the capture.
        host.setCaptureDrawn(key, false);
        yield* command(host, 2, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(debuggee.sent).toEqual([1, 2]);
      }).pipe(Effect.scoped),
  );

  it.effect("prods a guest its window stopped drawing until what waits on it settles", () =>
    Effect.gen(function* () {
      let drawsWhenCaptured = true;
      let capturesStall = false;
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        drawsOnlyWhenCaptured: () => drawsWhenCaptured,
        capturesStall: () => capturesStall,
      });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.nativeCaptures()).toBe(1);

      // A wait that settles within a frame is never prodded.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
      yield* TestClock.adjust("1 second");
      expect(debuggee.nativeCaptures()).toBe(1);

      // A long wait is prodded less often as it goes on, once per tick though it holds focus too.
      drawsWhenCaptured = false;
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      for (const [wait, prods] of [
        ["250 millis", 2],
        ["500 millis", 3],
        ["1 second", 4],
        ["2 seconds", 5],
        ["2 seconds", 6],
      ] as const) {
        yield* TestClock.adjust(wait);
        expect(debuggee.nativeCaptures()).toBe(prods);
      }
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(6);

      // A command that outlasts its first prod is painted like a capture, which also unthrottles it.
      // A wait the agent's turn gave up on is no longer prodded.
      yield* command(host, 5, "Runtime.evaluate");
      yield* settle;
      painting.length = 0;
      yield* TestClock.adjust("250 millis");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true]);
      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: false }),
      );
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true, false]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(5);

      // Captures Electron never settles pile up no further than two.
      capturesStall = true;
      yield* command(host, 6, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(6);
      // Even across a reattach of the same guest, as when DevTools closes.
      host.detach(key);
      host.attach(key, debuggee.tab);
      const reattached = yield* watchReplies(host);
      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(reattached)).toBe(7);
    }).pipe(Effect.scoped),
  );

  // regression: #51945 Playwright's setup of an iframe that went away kept capturing for days
  it.effect("stops prodding for a command sent to a frame that detached unanswered", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* watchReplies(host);
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      // No agent turn is running: Playwright sets up each new frame on its own.
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Runtime.runIfWaitingForDebugger",
            params: { id: 1 },
            sessionId: "FRAME-SESSION",
          }),
        }),
      );
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* TestClock.adjust("10 seconds");
      const afterDetach = debuggee.nativeCaptures();

      yield* TestClock.adjust("1 hour");
      expect(debuggee.nativeCaptures()).toBe(afterDetach);
    }).pipe(Effect.scoped),
  );

  // Each focus hold re-took Chromium's "Capturing" wake lock, so an idle page kept the display on.
  it.effect("leaves an idle guest unfocused while Playwright sets up targets the page starts", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* watchReplies(host);
      const send = (id: number, method: string, sessionId: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, params: { id }, sessionId }),
          }),
        );

      // What Playwright sends, outside any turn, for a worker the page starts...
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "WORKER-SESSION",
        targetInfo: { targetId: "WORKER", type: "worker" },
      });
      yield* send(1, "Runtime.enable", "WORKER-SESSION");
      yield* send(2, "Network.enable", "WORKER-SESSION");
      yield* send(3, "Runtime.runIfWaitingForDebugger", "WORKER-SESSION");
      yield* send(4, "Target.setAutoAttach", "WORKER-SESSION");
      // ...and for a target it does not drive, such as a service worker.
      yield* send(5, "Runtime.runIfWaitingForDebugger", "SERVICE-WORKER-SESSION");
      yield* send(6, "Target.detachFromTarget", "t3-preview-page");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3, 4, 5, 6]);

      yield* TestClock.adjust("1 hour");
      expect(debuggee.focusEmulation).toEqual([]);
      expect(debuggee.nativeCaptures()).toBe(0);

      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting on a screenshot the page navigated away from", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);

      // The superseded screenshot answering late must not start a third beside the second.
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 2]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("emulates focus while the server drives a guest, then lets a hidden one throttle", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.sent).toEqual([1]);
      debuggee.release();
      yield* settle;

      yield* TestClock.adjust("4 seconds");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* TestClock.adjust("10 seconds");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("keeps a guest focused while a command it is running is still pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      // An evaluation awaiting the page's next frame, which a throttled guest never paints.
      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a guest the agent used focused through its turn's pauses", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([]);

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      // The model thinks between steps; a focus-sensitive menu must not blur meanwhile.
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a streamed guest focused until its screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.startScreencast");
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* command(host, 2, "Page.stopScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer whose connection went away without stopping its screencast.
      yield* command(host, 3, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  // regression: #44003 agent typing into a cross-site iframe field was refused while the preview was unfocused
  it.effect("types into the cross-site frame holding an unfocused guest's focus", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      // The page's focus is an iframe whose document it cannot read; that frame focuses a field.
      const debuggee = makeDebuggee({
        answer: (method, sessionId) => {
          if (method === "Runtime.evaluate") {
            return sessionId === undefined
              ? { result: { type: "object", objectId: "FOCUSED-IFRAME" } }
              : { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "DOM.describeNode") return { node: { frameId: "FRAME" } };
          if (method === "Runtime.releaseObject") return {};
          return undefined;
        },
      });
      host.attach(key, debuggee.tab);
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      yield* command(host, 1, "Input.insertText");
      yield* settle;
      debuggee.release();
      yield* settle;

      expect(errors).toEqual([]);
      expect(debuggee.methods).toContain("Input.insertText");
      expect(debuggee.sessionIds[debuggee.methods.indexOf("Input.insertText")]).toBe(
        "FRAME-SESSION",
      );
      expect(debuggee.focusEmulationCalls).toContainEqual({
        enabled: true,
        sessionId: undefined,
      });
      expect(debuggee.focusEmulationCalls).toContainEqual({
        enabled: true,
        sessionId: "FRAME-SESSION",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "emulates focus in a late cross-site frame without holding the page behind its reply",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ deferFocus: true });
        host.attach(key, debuggee.tab);

        yield* command(host, 1, "DOM.enable");
        yield* settle;
        debuggee.settleFocus();
        yield* settle;

        debuggee.emit("Target.attachedToTarget", {
          sessionId: "LATE-FRAME-SESSION",
          targetInfo: { targetId: "LATE-FRAME", type: "iframe" },
        });
        debuggee.emit("Target.detachedFromTarget", { sessionId: "LATE-FRAME-SESSION" });
        yield* settle;
        yield* command(host, 2, "DOM.getDocument");
        yield* settle;

        expect(debuggee.focusEmulationCalls).toContainEqual({
          enabled: true,
          sessionId: "LATE-FRAME-SESSION",
        });
        expect(debuggee.sent).toContain(2);
      }).pipe(Effect.scoped),
  );

  it.effect("paints a hidden guest only while the screenshot it is taking is pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(painting).toEqual([]);

      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers once the guest paints; the queued one then takes its turn.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("paints a streamed guest until its last screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops a guest's screencast once its last streaming session detaches", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make(null);
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const nativeStops = () =>
        debuggee.methods.filter((method) => method === "Page.stopScreencast").length;

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      // Streamers go without stopping, such as viewers that closed.
      yield* raw({
        id: 5,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      const answered = [];
      for (let reply = 0; reply < 4; reply++) answered.push(yield* Queue.take(replies));
      expect(answered.toSorted()).toEqual([3, 4, 5, 6]);
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual(["/srv/downloads/guid-1"]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
  );

  it.effect.each(["CDP", "Electron"])(
    "forwards a human download only after its copy finishes when %s completes first",
    (first) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ answer: () => ({}) });
        host.attach(key, debuggee.tab);
        const downloads: string[] = [];
        const replies = yield* watchReplies(host, [], downloads);
        yield* enableDownloadEvents(host, replies);

        const copied = yield* Deferred.make<void>();
        let savePath = "";
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (path: string) => {
            savePath = path;
          },
          getSavePath: () => savePath,
          getFilename: () => "r.csv",
        });
        debuggee.emit("Page.downloadWillBegin", { guid: "human" });
        expect(
          host.placeDownload(
            debuggee.tab.webContents,
            item as unknown as Electron.DownloadItem,
            (source, name) => {
              expect([source, name]).toEqual(["/srv/downloads/human", "r.csv"]);
              return Deferred.await(copied);
            },
          ),
        ).toBe(true);

        const completed = { guid: "human", state: "completed" };
        if (first === "Electron") item.emit("done", {}, "completed");
        debuggee.emit("Page.downloadProgress", completed);
        yield* settle;
        expect(downloads, "Playwright can delete the staged download before the copy").toEqual([]);
        if (first === "CDP") item.emit("done", {}, "completed");

        // Other downloads can complete even while this copy is waiting.
        const agent = { guid: "agent", state: "completed" };
        debuggee.emit("Page.downloadWillBegin", { guid: "agent" });
        expect(
          host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem),
        ).toBe(true);
        debuggee.emit("Page.downloadProgress", agent);
        const progress = (params: typeof completed) =>
          encodeJson({ method: "Browser.downloadProgress", params });
        yield* settle;
        expect(downloads).toEqual([progress(agent)]);
        yield* Deferred.succeed(copied, undefined);
        yield* settle;
        expect(downloads).toEqual([progress(agent), progress(completed)]);
        yield* TestClock.adjust("30 seconds");
        expect(downloads).toEqual([progress(agent), progress(completed)]);
      }),
  );

  // Not only a relay without a tab: the scripts it left behind would run in the page it may not read.
  it.effect("takes a tab from the server on a page the server may not read", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make(null);
      const events: Array<string> = [];
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Effect.sync(() => events.push(decodeEvent(new TextDecoder().decode(line)).type)),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const page = { url: "http://localhost/", committed: undefined as string | undefined };
      const attached = (url = "http://localhost/", committed?: string) => {
        Object.assign(page, { url, committed });
        const debuggee = makeDebuggee({ page });
        host.attach(key, debuggee.tab);
        return debuggee;
      };
      /** What the server gets when the page then says something, or it asks something. */
      const heard = (debuggee: ReturnType<typeof makeDebuggee>) =>
        Effect.gen(function* () {
          yield* settle;
          events.length = 0;
          yield* host.handleCommandLine(
            encodeJson({
              type: "cdp",
              ...key,
              message: encodeJson({ id: 1, method: "Target.setAutoAttach" }),
            }),
          );
          yield* settle;
          debuggee.emit("Runtime.consoleAPICalled", { args: ["private"] });
          yield* settle;
          return events.splice(0).filter((type) => type === "cdp").length > 0;
        });

      for (const [url, committed] of [
        ["about:blank"],
        ["about:blank#blocked"],
        ["data:text/html,hi"],
        [""],
        // A failed load keeps its address over Chromium's own error page.
        ["http://localhost:1/", "chrome-error://chromewebdata/"],
      ] as const) {
        const debuggee = attached(url, committed);
        debuggee.navigate();
        expect(yield* heard(debuggee), url).toBe(true);
        expect(debuggee.debuggerAttached(), url).toBe(true);
      }

      for (const [url, committed] of [
        ["file:///home/u/gateway.json"],
        ["chrome://process-internals/"],
        ["view-source:http://localhost/"],
        // A newer navigation shows its address before its page is there.
        ["http://localhost/", "file:///home/u/gateway.json"],
      ] as const) {
        const refused = attached(url, committed);
        yield* settle;
        expect(events.splice(0), `attached on ${url}`).not.toContain("attached");
        expect(yield* heard(refused), `attached on ${url}`).toBe(false);
        const debuggee = attached();
        Object.assign(page, { url, committed });
        debuggee.navigate();
        expect(debuggee.debuggerAttached(), url).toBe(false);
        yield* settle;
        expect(events.at(-1), url).toBe("detached");
        expect(yield* heard(debuggee), url).toBe(false);
        // Even with no event for it.
        const unseen = attached();
        Object.assign(page, { url, committed });
        expect(yield* heard(unseen), `unseen ${url}`).toBe(false);
        expect(unseen.debuggerAttached(), `unseen ${url}`).toBe(false);
      }

      // Before the page exists, so nothing of it reaches the scripts either.
      const leaving = attached();
      leaving.startNavigation("mailto:a@example.com");
      expect(leaving.debuggerAttached()).toBe(true);
      leaving.startNavigation("file:///home/u/gateway.json");
      expect(leaving.debuggerAttached()).toBe(false);
      expect(yield* heard(leaving)).toBe(false);
    }),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Picks where the test runs, outside Effect.
  it.effect.runIf(NodeOS.platform() === "linux")(
    "hands a sandboxed server's uploads and downloads through main's own copies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-browser-host-" });
        const app = `${home}/.var/app/app.f10code.F10Code`;
        const shared = `${app}/data/f10/downloads`;
        const layerEnvironment = DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.17",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
          serverInFlatpakSandbox: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              DesktopConfig.layerTest({
                XDG_CONFIG_HOME: `${app}/config`,
                XDG_DATA_HOME: `${app}/data`,
              }),
            ),
          ),
        );
        const secrets = [
          `${app}/gateway/gateway.json`,
          `${app}/config/f10code/catalog.json`,
          `${app}/config/fontconfig/fonts.conf`,
          `${app}/cache/fontconfig/a`,
          `${app}/data/pki/key4.db`,
          `${app}/.ld.so/cache`,
          `${home}/.ssh/known_hosts`,
        ];
        for (const file of [...secrets, `${shared}/mine.txt`]) {
          yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, file);
        }
        const host = yield* DesktopBrowserHost.DesktopBrowserHost.pipe(
          Effect.provide(
            DesktopBrowserHost.layer.pipe(Layer.provide([layerEnvironment, FetchHttpClient.layer])),
          ),
        );

        const uploads: Array<ReadonlyArray<string>> = [];
        const debuggee = makeDebuggee({
          answer: (method, _session, params) => {
            if (method === "DOM.setFileInputFiles") uploads.push(params["files"] as Array<string>);
            return {};
          },
        });
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);
        let id = 0;
        const send = (method: string, params: unknown, sessionId?: string) =>
          Effect.gen(function* () {
            id += 1;
            yield* host.handleCommandLine(
              encodeJson({
                type: "cdp",
                ...key,
                message: encodeJson({
                  id,
                  method,
                  params,
                  ...(sessionId === undefined ? {} : { sessionId }),
                }),
              }),
            );
            expect(yield* Queue.take(replies)).toBe(id);
          });
        const upload = (file: string) =>
          send("DOM.setFileInputFiles", { files: [file] }, "t3-preview-page");

        yield* upload(`${shared}/mine.txt`);
        const [copy] = uploads[0]!;
        expect(copy).not.toContain(shared);
        expect(yield* fs.readFileString(copy!)).toBe(`${shared}/mine.txt`);
        for (const file of secrets) yield* upload(file);
        expect(uploads).toHaveLength(1);

        yield* send("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          downloadPath: shared,
        });
        debuggee.emit("Page.downloadWillBegin", { guid: "guid-1" });
        const saved = yield* Deferred.make<string>();
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (path: string) => void Deferred.doneUnsafe(saved, Effect.succeed(path)),
          getFilename: () => "r.csv",
        });
        const handedOver = yield* Deferred.make<string>();
        expect(
          host.placeDownload(
            debuggee.tab.webContents,
            item as unknown as Electron.DownloadItem,
            () => Deferred.succeed(handedOver, "").pipe(Effect.asVoid),
          ),
        ).toBe(true);
        const savePath = yield* Deferred.await(saved);
        expect(savePath).not.toContain(shared);
        yield* fs.writeFileString(savePath, "download");
        item.emit("done", {}, "completed");
        yield* Deferred.await(handedOver);
        expect(yield* fs.readFileString(`${shared}/guid-1`)).toBe("download");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "DOM.getDocument", params: {} }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: 1, y: 1 },
          }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  // regression: #47934 a page script the agent still awaits lost its download to the user
  it.effect("keeps a download with the agent while its slow page script is still running", () =>
    Effect.gen(function* () {
      using now = vi.spyOn(performance, "now").mockReturnValue(10_000);
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      const sent = debuggee.nextSend();
      yield* command(host, 1, "Runtime.evaluate");
      yield* Effect.promise(() => sent);
      now.mockReturnValue(16_000);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("keeps downloads with the agent after its script returned, until a person acts", () =>
    Effect.gen(function* () {
      let time = 10_000;
      using _now = vi.spyOn(performance, "now").mockImplementation(() => time);
      const host = yield* makeDrawnHost;
      const { webContents } = makeDebuggee().tab;
      const press = (type: string) => webContents.emit("before-mouse-event" as never, {}, { type });
      const debuggee = makeDebuggee({
        answer: (method) => (method === "Input.dispatchMouseEvent" ? undefined : {}),
      });
      const tab = { ...debuggee.tab, webContents };
      host.attach(key, tab);
      const replies = yield* watchReplies(host);
      const run = (method: string, params: Record<string, unknown>) =>
        Effect.gen(function* () {
          const sent = method === "Input.dispatchMouseEvent" ? debuggee.nextSend() : null;
          yield* host.handleCommandLine(
            encodeJson({
              type: "cdp",
              ...key,
              message: encodeJson({ id: 1, method, params, sessionId: "t3-preview-page" }),
            }),
          );
          if (sent) {
            yield* Effect.promise(() => sent);
            // Over a rounded cross-site frame Electron reports the press only after the send returns.
            press("mouseDown");
            debuggee.release();
          }
          yield* Queue.take(replies);
          time += 60_000;
          return host.humanStartedDownload(webContents);
        });
      const script = { expression: "0", awaitPromise: true, returnByValue: true };
      const read = { expression: "0", returnByValue: true };

      expect(yield* run("Runtime.evaluate", read), "the server's own read").toBe(true);
      expect(yield* run("Runtime.evaluate", { ...read, contextId: 7 })).toBe(true);
      expect(yield* run("Runtime.evaluate", script)).toBe(false);
      press("mouseMove");
      expect(host.humanStartedDownload(webContents), "a pointer passing over").toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a person's press").toBe(true);

      const agentPress = { type: "mousePressed", x: 1, y: 1 };
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a press after the agent's").toBe(true);
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      host.personTookPage(webContents);
      expect(host.humanStartedDownload(webContents), "the window's own toolbar").toBe(true);
    }),
  );

  const startNavigation =
    (isSameDocument: boolean) => (debuggee: ReturnType<typeof makeDebuggee>) =>
      debuggee.tab.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument });
  it.effect.each([
    {
      name: "a new document starts loading",
      before: () => {},
      during: startNavigation(false),
      delivered: [],
    },
    {
      name: "the loading document commits",
      before: startNavigation(false),
      during: (debuggee: ReturnType<typeof makeDebuggee>) => debuggee.navigate(),
      delivered: [],
    },
    {
      name: "the page changes its own history",
      before: () => {},
      during: startNavigation(true),
      delivered: ["Input.dispatchMouseEvent"],
    },
  ])(
    "drops a press waiting on host composition only if the guest leaves its document: $name",
    ({ before, during, delivered }) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const dispatched: Array<string> = [];
        const debuggee = makeDebuggee({
          answer: (method) => {
            if (!method.startsWith("Input.")) return undefined;
            dispatched.push(method);
            return {};
          },
        });
        const started = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        Object.assign(debuggee.tab.webContents, {
          hostWebContents: {
            isDestroyed: () => false,
            executeJavaScript: () => {
              started.resolve();
              return finished.promise;
            },
          },
        });
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);
        before(debuggee);
        const message = {
          id: 1,
          method: "Input.dispatchMouseEvent",
          sessionId: "t3-preview-page",
          params: { type: "mousePressed" },
        };
        yield* host.handleCommandLine(
          encodeJson({ type: "cdp", ...key, message: encodeJson(message) }),
        );
        yield* Effect.promise(() => started.promise);
        during(debuggee);
        finished.resolve();
        expect(yield* Queue.take(replies)).toBe(1);
        expect(dispatched).toEqual(delivered);
      }).pipe(Effect.scoped),
  );

  it.effect("relays no input to a guest while the person at its window annotates it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make(null);
      const debuggee = makeDebuggee();
      let annotating = true;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating });
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* settle;

      // A viewer's own session and the page's, as a person and an agent send them.
      yield* raw({
        id: 10,
        method: "Input.dispatchKeyEvent",
        params: { id: 10, type: "rawKeyDown" },
        sessionId: "t3-preview-page-1",
      });
      yield* command(host, 11, "Input.insertText");
      yield* command(host, 12, "Input.dispatchKeyEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([10, 11, 12]);

      // The page stays readable meanwhile, and input resumes once the annotation ends.
      yield* command(host, 20, "DOM.getDocument");
      yield* settle;
      expect(debuggee.methods).toEqual(["DOM.getDocument"]);
      annotating = false;
      yield* command(host, 21, "Input.insertText");
      yield* settle;
      expect(debuggee.methods).toHaveLength(2);
      expect(refusals).toEqual([10, 11, 12]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "lets a viewer answer the dialog of a reload the page's unsaved-changes guard blocks",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make(null);
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const dialogEvents: Array<string> = [];
        yield* host.events.pipe(
          Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type !== "cdp") return;
              const { method, sessionId } = decodeCdpMessage(event.message);
              if (method?.includes("Dialog") && sessionId === "t3-preview-page") {
                dialogEvents.push(method.slice("Page.javascriptDialog".length));
              }
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const raw = (message: Record<string, unknown>) =>
          host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
        yield* raw({ id: 1, method: "Target.setAutoAttach", params: {} });
        yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
        yield* settle;
        // A streamed viewer reloads on its own session; the dialog is answered on the page's.
        const reload = (id: number) =>
          raw({ id, method: "Page.reload", params: {}, sessionId: "t3-preview-page-1" });
        const answer = (id: number, accept: boolean) =>
          raw({
            id,
            method: "Page.handleJavaScriptDialog",
            params: { accept },
            sessionId: "t3-preview-page",
          });

        // Electron closes the dialog at once; the server must still see it open.
        yield* reload(10);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents).toEqual(["Opening"]);

        // Stay: the dialog closes and the page is left alone.
        yield* answer(11, false);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(1);

        // Leave: the reload is sent again and passes the guard without a second dialog.
        yield* reload(20);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        yield* answer(21, true);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed", "Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(3);
        expect(debuggee.blockUnload()).toBe(true);
        expect(dialogEvents).toHaveLength(4);

        // An unload no server command asked for stays blocked, and its dialog closes as before.
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents.slice(4)).toEqual(["Opening", "Closed"]);
        expect(debuggee.methods).not.toContain("Page.handleJavaScriptDialog");
      }).pipe(Effect.scoped),
  );
});
