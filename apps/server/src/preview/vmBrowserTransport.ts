/**
 * What Playwright hears from a VM's browser. Playwright keeps an object for every request, frame,
 * worker and dialog a page makes, for as long as the tab is open, so a page could fill the server's
 * memory. It gets only the page itself and its main document, with each text cut short.
 */
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { ConnectOverCDPTransport } from "playwright-core";

import { BADGE_STUB } from "./ServerBrowserContexts.ts";

// Room for the longest address Chrome opens, 2 MB, a few times over. Without its event the tab would keep
// showing the page before it.
const MAX_EVENT_CHARS = 8 * 1024 * 1024;
const MAX_FRAME_CHARS = 16 * 1024 * 1024;
// Far past the ids Playwright counts up from 1.
const WORKER_STUB_ID = 2 ** 30;
const WORKER_RESUME_ID = WORKER_STUB_ID + 1;
const WORKER_DETACH_ID = WORKER_STUB_ID + 2;
const CRASH_ID = WORKER_STUB_ID + 3;
const FIRST_PROBE_ID = WORKER_STUB_ID + 4;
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
const SESSION_ID = /"sessionId":"(\w+)"\}$/u;
// A resource inside a page has a number, a document the id of its loader.
const RESOURCE_EVENT = /^\{"method":"Network\.\w+","params":\{"requestId":"\d+\.\d+"/u;
const START_CHARS = 128;
const END_CHARS = 64;

/** After so many unanswered checks the page that jams the browser crashes, and after as many more the browser ends. */
const JAM_CHECKS = 3;
/** What a page must have said meanwhile to be the one that jams, or it's the computer that is slow. */
const JAM_COST = 4_000;
const CHARS_PER_COST = 12 * 1024;

export interface BrowserMessage {
  readonly start: string;
  readonly end: string;
  readonly length: number;
  /** Undefined for one that nobody gets. */
  readonly raw: string | undefined;
}

/** Splits Chrome's NUL-delimited messages, keeping only the start of one that nobody gets. */
export const makeMessageReader = () => {
  let parts: Array<string> = [];
  let chars = 0;
  let start = "";
  let tail = "";
  let dropped = false;
  const append = (text: string) => {
    if (start.length < START_CHARS) start = (start + text).slice(0, START_CHARS);
    tail = (tail + text.slice(-END_CHARS)).slice(-END_CHARS);
    chars += text.length;
    if (dropped) return;
    const event = EVENT.exec(start)?.[1];
    const limit = event === undefined || event === FRAME_EVENT ? MAX_FRAME_CHARS : MAX_EVENT_CHARS;
    if (
      chars > limit ||
      (event !== undefined && (!PASSED_EVENTS.has(event) || RESOURCE_EVENT.test(start)))
    ) {
      dropped = true;
      parts = [];
      return;
    }
    parts.push(text);
  };
  return (text: string) => {
    const messages: Array<BrowserMessage> = [];
    let from = 0;
    for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", from)) {
      append(text.slice(from, end));
      messages.push({ start, end: tail, length: chars, raw: dropped ? undefined : parts.join("") });
      parts = [];
      chars = 0;
      start = "";
      tail = "";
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
  /** It is on its way out, so nobody gets its events. */
  ended: boolean;
}

const makeEventFilter = (pages: Map<string, PageSession>) => {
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
        // Cut short, the address would lead somewhere else.
        return page.own || params.userGesture !== true || String(params.url).length > MAX_TEXT_CHARS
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
          ended: false,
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
    // Chrome would repeat a request's whole body in its event, escaped to several times the size: a page
    // that uploads something large stands still meanwhile, and looks like one that jams. 0 is no limit.
    case "Network.enable":
      return { ...message, params: { ...message.params, maxPostDataSize: 1 } };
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
  const pages = new Map<string, PageSession>();
  const filter = makeEventFilter(pages);
  /** What each page's session has said since the last answered check. */
  const said = new Map<string, number>();
  let probeId = FIRST_PROBE_ID;
  let unanswered = 0;
  let crashed = false;
  const write = (message: object) =>
    Queue.offerUnsafe(outgoing, encoder.encode(`${encodeJson(message)}\0`));
  const endPage = (targetId: unknown) => {
    for (const page of pages.values()) if (page.frameId === targetId) page.ended = true;
  };
  const transport: ConnectOverCDPTransport = {
    send: (message) => {
      const { id, sessionId } = message as { readonly id?: number; readonly sessionId?: string };
      if (id !== undefined) sessions.set(id, sessionId);
      const { method, params } = message as Message;
      if (method === "Target.closeTarget") endPage(fieldsOf(params).targetId);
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
    if (id === probeId) {
      unanswered = 0;
      crashed = false;
      said.clear();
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
  /** Says whether Playwright got it, or whether its page is on its way out. */
  const deliver = ({ start, end, length, raw }: BrowserMessage): "given" | "dropped" | "ended" => {
    const id = REPLY_ID.exec(start)?.[1];
    if (id === undefined) {
      const from = SESSION_ID.exec(end)?.[1];
      const page = from === undefined ? undefined : pages.get(from);
      if (from !== undefined && page !== undefined) {
        if (page.ended && EVENT.exec(start)?.[1] !== "Inspector.targetCrashed") return "ended";
        said.set(from, (said.get(from) ?? 0) + 1 + length / CHARS_PER_COST);
      }
    }
    const sessionId = id === undefined ? undefined : sessions.get(Number(id));
    if (id !== undefined) sessions.delete(Number(id));
    if (raw !== undefined) {
      const message = decodeJson(raw);
      if (message._tag === "None") return "dropped";
      if (stubbed(message.value as Message)) return "dropped";
      const passed = id === undefined ? filter(message.value as Message) : message.value;
      if (!passed) return "dropped";
      transport.onmessage?.(passed);
    } else if (id !== undefined) {
      transport.onmessage?.({
        id: Number(id),
        ...(sessionId === undefined ? {} : { sessionId }),
        error: { code: -32000, message: "The page returned too much." },
      });
    } else return "dropped";
    return "given";
  };
  const probe = () => {
    probeId += 1;
    write({ id: probeId, method: "Browser.getVersion" });
  };
  /**
   * Asks the browser for a sign of life, once a second. Its answer waits behind everything its pages
   * say, so one page that never stops would keep the VM's other tabs from loading. That page crashes.
   * Says whether the browser is lost, still busy with what the page left.
   */
  const check = () => {
    if (unanswered === 0) {
      if (said.size === 0) return false;
      probe();
    }
    unanswered += 1;
    if (unanswered <= JAM_CHECKS) return false;
    if (crashed) return true;
    const [sessionId, cost] = [...said].reduce(
      (most, next) => (next[1] > most[1] ? next : most),
      ["", 0],
    );
    if (cost < JAM_COST) return false;
    endPage(pages.get(sessionId)?.frameId);
    write({ id: CRASH_ID, method: "Page.crash", sessionId });
    // An answer to the one before says nothing of what the browser does now.
    probe();
    crashed = true;
    unanswered = 1;
    return false;
  };
  return { transport, deliver, check };
};
