/**
 * What Playwright hears from a VM's browser. Playwright keeps an object for every request, frame,
 * worker and dialog a page makes, for as long as the tab is open, so a page could fill the server's
 * memory. It gets only the page itself and its main document, with each text cut short.
 */
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { ConnectOverCDPTransport } from "playwright-core";

import { BADGE_STUB } from "./ServerBrowserContexts.ts";

const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_FRAME_CHARS = 16 * 1024 * 1024;
// Far past the ids Playwright counts up from 1.
const WORKER_STUB_ID = 2 ** 30;
const WORKER_RESUME_ID = WORKER_STUB_ID + 1;
const WORKER_DETACH_ID = WORKER_STUB_ID + 2;
/** The longest URL a tab reports. */
const MAX_TEXT_CHARS = 2_048;
const FRAME_EVENT = "Page.screencastFrame";
const PASSED_EVENTS: ReadonlySet<string> = new Set([
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Inspector.targetCrashed",
  FRAME_EVENT,
  "Page.frameNavigated",
  "Page.navigatedWithinDocument",
  "Page.frameRequestedNavigation",
  "Page.lifecycleEvent",
  "Page.javascriptDialogOpening",
  "Page.javascriptDialogClosed",
  "Page.windowOpen",
  "Runtime.bindingCalled",
  "Runtime.executionContextCreated",
  "Runtime.executionContextDestroyed",
  "Runtime.executionContextsCleared",
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
]);
const EVENT = /^\{"method":"([\w.]+)"/u;
const REPLY_ID = /^\{"id":(\d+)[,}]/u;

/** Splits Chrome's NUL-delimited messages, keeping only the start of one that nobody gets. */
export const makeMessageReader = () => {
  let parts: Array<string> = [];
  let chars = 0;
  let start = "";
  let dropped = false;
  const append = (text: string) => {
    if (start.length < 64) start = (start + text).slice(0, 64);
    chars += text.length;
    if (dropped) return;
    const event = EVENT.exec(start)?.[1];
    const limit = event === undefined || event === FRAME_EVENT ? MAX_FRAME_CHARS : MAX_EVENT_CHARS;
    if (chars > limit || (event !== undefined && !PASSED_EVENTS.has(event))) {
      dropped = true;
      parts = [];
      return;
    }
    parts.push(text);
  };
  return (text: string) => {
    const messages: Array<{ readonly start: string; readonly raw: string | undefined }> = [];
    let from = 0;
    for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", from)) {
      append(text.slice(from, end));
      messages.push({ start, raw: dropped ? undefined : parts.join("") });
      parts = [];
      chars = 0;
      start = "";
      dropped = false;
      from = end + 1;
    }
    if (from < text.length) append(text.slice(from));
    return messages;
  };
};

type Fields = Readonly<Record<string, unknown>>;
interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly sessionId?: string;
  readonly params?: Fields;
}

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});
const encoder = new TextEncoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** A copy, since a slice would keep all of `text` in memory. */
export const copyText = (text: string, length = MAX_TEXT_CHARS) =>
  text.length <= length ? text : Buffer.from(text.slice(0, length), "utf16le").toString("utf16le");

const copyTexts = (value: unknown): unknown => {
  if (typeof value === "string") return copyText(value);
  if (Array.isArray(value)) return value.slice(0, 64).map(copyTexts);
  if (!isFields(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, copyTexts(field)]));
};

const withoutHeaders = (response: unknown) => {
  const { url, status, statusText, mimeType, protocol, timing } = fieldsOf(response);
  return { url, status, statusText, mimeType, protocol, timing, headers: {} };
};

interface PageSession {
  /** A page's target and its main frame share an id. */
  readonly frameId: unknown;
  /** Playwright's own, which it was given; the others are the ones it asked for. */
  readonly own: boolean;
  readonly documents: Set<unknown>;
}

const makeEventFilter = () => {
  const pages = new Map<string, PageSession>();

  const pageEvent = (page: PageSession, method: string, params: Fields): Fields | undefined => {
    switch (method) {
      case "Page.frameNavigated":
        return fieldsOf(params.frame).id === page.frameId ? params : undefined;
      case "Page.navigatedWithinDocument":
      case "Page.frameRequestedNavigation":
        return params.frameId === page.frameId ? params : undefined;
      case "Page.lifecycleEvent":
        return params.frameId === page.frameId &&
          (params.name === "load" || params.name === "DOMContentLoaded")
          ? params
          : undefined;
      case "Runtime.executionContextCreated":
        return fieldsOf(fieldsOf(params.context).auxData).frameId === page.frameId
          ? params
          : undefined;
      // Playwright queues the features of each until a window opens, and here none does.
      case "Page.windowOpen":
        return page.own || params.userGesture !== true
          ? undefined
          : { url: params.url, userGesture: true };
      case "Network.requestWillBeSent": {
        const { requestId, loaderId, documentURL, type, frameId, timestamp, wallTime } = params;
        if (requestId !== loaderId || type !== "Document" || frameId !== page.frameId) return;
        page.documents.add(requestId);
        const { url, method: verb } = fieldsOf(params.request);
        return {
          requestId,
          loaderId,
          documentURL,
          type,
          frameId,
          timestamp,
          wallTime,
          request: { url, method: verb, headers: {} },
          initiator: { type: "other" },
          redirectHasExtraInfo: false,
          ...(params.redirectResponse === undefined
            ? {}
            : { redirectResponse: withoutHeaders(params.redirectResponse) }),
        };
      }
      case "Network.responseReceived":
        return page.documents.has(params.requestId)
          ? { ...params, response: withoutHeaders(params.response), hasExtraInfo: false }
          : undefined;
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        return page.documents.delete(params.requestId) ? params : undefined;
      default:
        return params;
    }
  };

  return (message: Message): Message | undefined => {
    const { method = "", sessionId } = message;
    const params = fieldsOf(message.params);
    const attached = String(params.sessionId);
    if (method === "Target.attachedToTarget") {
      const target = fieldsOf(params.targetInfo);
      if (target.type === "page") {
        pages.set(attached, {
          frameId: target.targetId,
          own: sessionId === undefined,
          documents: new Set(),
        });
      }
    } else if (method === "Target.detachedFromTarget") pages.delete(attached);
    else if (method === FRAME_EVENT) return message;
    else if (sessionId !== undefined) {
      const page = pages.get(sessionId);
      const passed = page && pageEvent(page, method, params);
      return passed && { method, sessionId, params: fieldsOf(copyTexts(passed)) };
    }
    return { ...message, params: fieldsOf(copyTexts(params)) };
  };
};

const adjusted = (message: Message): Message => {
  switch (message.method) {
    // Leaves out the workers and frames inside a page, whose number has no end either.
    case "Target.setAutoAttach":
      return {
        ...message,
        params:
          message.sessionId === undefined
            ? { ...message.params, filter: [{ type: "page" }, { type: "service_worker" }] }
            : { ...message.params, autoAttach: false, waitForDebuggerOnStart: false },
      };
    // Playwright claims a click for each, which would let the page open a tab.
    case "Runtime.evaluate":
    case "Runtime.callFunctionOn":
      return { ...message, params: { ...message.params, userGesture: false } };
    default:
      return message;
  }
};

export const makeTransport = (outgoing: Queue.Enqueue<Uint8Array>) => {
  const sessions = new Map<number, string | undefined>();
  const filter = makeEventFilter();
  const write = (message: object) =>
    Queue.offerUnsafe(outgoing, encoder.encode(`${encodeJson(message)}\0`));
  const transport: ConnectOverCDPTransport = {
    send: (message) => {
      const { id, sessionId } = message as { readonly id?: number; readonly sessionId?: string };
      if (id !== undefined) sessions.set(id, sessionId);
      write(adjusted(message));
    },
    // The browser goes with its scope.
    close: () => {},
  };
  /** A service worker, which waits as it starts, gets its stub and is let go. Playwright never hears of it. */
  const stubbed = ({ id, method, sessionId, params = {} }: Message) => {
    if (id === WORKER_RESUME_ID) {
      write({ id: WORKER_DETACH_ID, method: "Target.detachFromTarget", params: { sessionId } });
    }
    if (id !== undefined) return id >= WORKER_STUB_ID;
    if (method !== "Target.attachedToTarget") return false;
    if (fieldsOf(params.targetInfo).type !== "service_worker") return false;
    const worker = { sessionId: params.sessionId };
    write({
      ...worker,
      id: WORKER_STUB_ID,
      method: "Runtime.evaluate",
      params: { expression: BADGE_STUB },
    });
    write({ ...worker, id: WORKER_RESUME_ID, method: "Runtime.runIfWaitingForDebugger" });
    return true;
  };
  const deliver = (start: string, raw: string | undefined) => {
    const id = REPLY_ID.exec(start)?.[1];
    const sessionId = id === undefined ? undefined : sessions.get(Number(id));
    if (id !== undefined) sessions.delete(Number(id));
    if (raw !== undefined) {
      const message = decodeJson(raw);
      if (message._tag === "None") return;
      if (stubbed(message.value as Message)) return;
      const passed = id === undefined ? filter(message.value as Message) : message.value;
      if (passed) transport.onmessage?.(passed);
    } else if (id !== undefined) {
      transport.onmessage?.({
        id: Number(id),
        ...(sessionId === undefined ? {} : { sessionId }),
        error: { code: -32000, message: "The page returned too much." },
      });
    }
  };
  return { transport, deliver };
};
