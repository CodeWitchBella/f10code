import type { pageConsole } from "@t3tools/shared/htmlPageDrawing";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_MESSAGES = 60;
const MAX_TEXT_CHARS = 600;

/**
 * Keeps the console of an agent's page, in the page. It goes before the page's own code, which can
 * undo it and then only loses its own console: nothing here is trusted or sent anywhere. Not calling
 * the browser's console matters, since Chromium sends that to the main process whole.
 */
const COLLECT = String.raw`(() => {
  delete window.RTCPeerConnection;
  delete window.webkitRTCPeerConnection;
  const messages = [];
  let omitted = 0;
  const clip = (text) => text.slice(0, ${MAX_TEXT_CHARS});
  const add = (level, text, address) => {
    if (messages.length < ${MAX_MESSAGES}) messages.push([level, clip(text), address && clip(address)]);
    else omitted += 1;
  };
  const describe = (value) => {
    try {
      if (value instanceof Error) return clip(String(value.stack || value));
      if (Array.isArray(value)) return "Array(" + value.length + ")";
      if (typeof value === "object" && value !== null) return clip(String(value.constructor?.name || "Object"));
      return clip(String(value));
    } catch {
      return "Object";
    }
  };
  const levels = { log: "log", debug: "log", dir: "log", dirxml: "log", table: "log", trace: "log",
    info: "info", warn: "warning", error: "error" };
  const write = (level, values) => add(level, values.slice(0, 20).map(describe).join(" "));
  for (const name of Object.keys(console)) {
    if (typeof console[name] !== "function") continue;
    const level = levels[name];
    console[name] = (...values) => { if (level) write(level, values); };
  }
  console.assert = (passed, ...values) => { if (!passed) write("error", ["Assertion failed:", ...values]); };
  addEventListener("error", (event) => {
    if (event.target instanceof Element) {
      const address = String(event.target.currentSrc || event.target.src || event.target.href || "");
      return add("error", "Failed to load resource: " + clip(address), address);
    }
    event.preventDefault();
    add("error", event.error instanceof Error ? describe(event.error) : String(event.message));
  }, true);
  addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    add("error", "Uncaught (in promise) " + describe(event.reason));
  }, true);
  addEventListener("securitypolicyviolation", ({ blockedURI, effectiveDirective }) => {
    add("error", "Loading '" + blockedURI.slice(0, 300) + "' violates the following Content Security Policy directive: "
      + effectiveDirective, "refused " + blockedURI);
  }, true);
  addEventListener("t3-console-read", () => {
    const refused = new Set(messages.map(([, , address]) => address));
    const kept = messages.filter(([, , address]) => !refused.has(clip("refused " + address)));
    dispatchEvent(new CustomEvent("t3-console", { detail: JSON.stringify([kept, omitted]) }));
  });
})();`;

export const PAGE_CONSOLE_SCRIPT = `<script>${COLLECT}</script>`;

/**
 * Asks the page for its console, from a world the page can't touch: the limits that protect the
 * main process are these.
 */
export const READ_PAGE_CONSOLE = `(() => {
  let answer;
  const listen = (event) => { answer = event.detail; };
  addEventListener("t3-console", listen);
  dispatchEvent(new Event("t3-console-read"));
  removeEventListener("t3-console", listen);
  try {
    const [messages, omitted] = JSON.parse(String(answer).slice(0, ${MAX_MESSAGES * MAX_TEXT_CHARS * 8}));
    return {
      messages: messages.slice(0, ${MAX_MESSAGES}).map(([level, text]) => ({
        level: String(level).slice(0, 10),
        text: String(text).slice(0, ${MAX_TEXT_CHARS}),
      })),
      omitted: Number(omitted),
    };
  } catch {
    return null;
  }
})()`;

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        level: Schema.Literals(["log", "info", "warning", "error"]),
        text: Schema.String,
      }),
    ),
    omitted: Schema.Finite,
  }),
);

export const addPageConsole = (answer: unknown, log: ReturnType<typeof pageConsole>) => {
  const { messages, omitted } = Option.getOrElse(decodeAnswer(answer), () => ({
    messages: [],
    omitted: 0,
  }));
  messages.forEach(log.add);
  log.omit(omitted);
};
