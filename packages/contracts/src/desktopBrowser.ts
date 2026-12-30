import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** An agent's HTML page for the desktop app to draw in a hidden view: its name for the answer. */
const PageRequest = { requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)) };
const PageWidth = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }));
const LocalPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));
const PageToDraw = {
  ...PageRequest,
  /** Whose page it is: pages of two threads never share a browser session. */
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  html: Schema.String.check(Schema.isMaxLength(27_262_976)),
  /** Empty or `#...`. */
  urlFragment: Schema.String.check(Schema.isMaxLength(65_536), Schema.isPattern(/^(?:#.*)?$/)),
  /**
   * The server's proxy on 127.0.0.1, which decides, and the most it could let through; none means
   * no network.
   */
  network: Schema.optionalKey(
    Schema.Struct({
      port: LocalPort,
      allowlist: Schema.Array(Schema.String),
    }),
  ),
};

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};

export const DesktopBrowserEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("attached"), ...TabKey }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String,
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
  /** The desktop app's own recorder, which can film a tab that is not on screen, started or stopped. */
  Schema.Struct({ type: Schema.Literal("recording"), ...TabKey, recording: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("pageDrawn"),
    ...PageRequest,
    png: Schema.String,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    consoleMessages: Schema.Array(
      Schema.Struct({
        level: Schema.Literals(["log", "info", "warning", "error"]),
        text: Schema.String,
      }),
    ),
  }),
  /** The page's height by width, and its text for Find. */
  Schema.Struct({
    type: Schema.Literal("pageMeasured"),
    ...PageRequest,
    heights: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])),
    text: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("pageFailed"), ...PageRequest, reason: Schema.String }),
  /** Its end shows as the end of its connection. */
  Schema.Struct({ type: Schema.Literal("vmBrowserStarted"), ...PageRequest }),
  Schema.Struct({
    type: Schema.Literal("vmBrowserFailed"),
    ...PageRequest,
    reason: Schema.Literals(["install", "sandbox", "launch"]),
    detail: Schema.String,
  }),
  /** Not started: its browser is still being installed. */
  Schema.Struct({
    type: Schema.Literal("vmBrowserInstalling"),
    ...PageRequest,
    downloadedBytes: Schema.Int,
    totalBytes: Schema.Int,
    unpacking: Schema.Boolean,
  }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

/** One character each, after the `requestId`. */
export const VM_BROWSER_CONNECTION = {
  /** Then passes on the browser's debugging pipe. */
  pipe: "p",
  /** Carries nothing, so that a full pipe can't hide its end. */
  life: "l",
} as const;

export const DesktopBrowserCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** The size a streamed viewer asks for; the page takes it only while no desktop window shows it. */
  Schema.Struct({
    type: Schema.Literal("viewerSize"),
    ...TabKey,
    size: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  }),
  /** Whether an agent turn runs on the thread, so the tabs it uses stay focused between steps. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    threadId: TrimmedNonEmptyString,
    active: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("drawPage"),
    ...PageToDraw,
    width: PageWidth,
    appearance: Schema.Literals(["light", "dark"]),
  }),
  Schema.Struct({
    type: Schema.Literal("measurePage"),
    ...PageToDraw,
    widths: Schema.Array(PageWidth).check(Schema.isMaxLength(24)),
  }),
  /** Nobody waits for the page any more. */
  Schema.Struct({ type: Schema.Literal("cancelPage"), ...PageRequest }),
  /**
   * Starts a browser for a VM's servers. The desktop connects to `cdpPort` on 127.0.0.1 twice, saying
   * the `requestId` and which of `VM_BROWSER_CONNECTION` it is. The browser ends with either and
   * reaches nothing but the proxy at `proxyPort`.
   */
  Schema.Struct({
    type: Schema.Literal("startVmBrowser"),
    ...PageRequest,
    cdpPort: LocalPort,
    proxyPort: LocalPort,
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;
