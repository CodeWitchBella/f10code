// node --import "file:///…/hook.mjs?delay=<ms>&expire=<seconds>": loads the server's sources with small edits, so that
// no worktree has to change. Logs "[prove] <ms since epoch> <event>" lines. delay: holds "accepts commands" back that long.
// expire: a device labelled "expiring" loses its session that many seconds after Node first saw it.
import { registerHooks } from "node:module";
const params = new URL(import.meta.url).searchParams;
const delay = Number(params.get("delay") ?? 0);
const expire = Number(params.get("expire") ?? 0);
// mem=1 (with --expose-gc) logs Node's live heap every second. nofix=1 takes away the limit and the early end of a
// connection nobody reads yet, as the control for flood.ts.
if (params.get("mem"))
  setInterval(() => {
    globalThis.gc();
    const m = process.memoryUsage();
    console.error(
      `[prove] ${Date.now()} mem heap=${Math.round(m.heapUsed / 1048576)} rss=${Math.round(m.rss / 1048576)}`,
    );
  }, 1000).unref();
const nofix = params.get("nofix") !== null;
const L = (text) => `console.error("[prove] " + Date.now() + " " + ${text});`;
const E = (text) => `Effect.sync(() => { ${L(text)} })`;
const once = (globalThis.__proveSeen = new Map());
globalThis.__proveClamp = (i) => {
  if (!expire || i === undefined || !String(i.label).includes("expiring")) return i;
  if (!once.has(i.sessionId)) once.set(i.sessionId, Date.now() + expire * 1000);
  return { ...i, expiresAt: once.get(i.sessionId) };
};
const edits = {
  "/serverRuntimeStartup.ts": [
    [
      "yield* options?.activate ?? Effect.void;",
      `yield* ${E('"startup-held"')}; yield* Effect.sleep(${delay}); yield* options?.activate ?? Effect.void;`,
    ],
    [
      "yield* commandGate.signalCommandReady;",
      `yield* commandGate.signalCommandReady; yield* ${E('"accepts-commands"')};`,
    ],
  ],
  "/gateway/GatewayLink.ts": [
    [
      'link.write({\n      type: "hello",',
      `${L('"hello " + Math.round(performance.now())')} link.write({\n      type: "hello",`,
    ],
    [
      "const identity = frame.identity;",
      `const identity = globalThis.__proveClamp(frame.identity); ${L('"open " + frame.kind + " chan=" + frame.chan + " " + identity?.label')}`,
    ],
    [
      "runSync(sessions.replace(frame.sessions))",
      "runSync(sessions.replace(frame.sessions.map(globalThis.__proveClamp)))",
    ],
    [
      "runSync(sessions.upsert(frame.identity))",
      "runSync(sessions.upsert(globalThis.__proveClamp(frame.identity)))",
    ],
    ["sockets?.delete(ws);", `sockets?.delete(ws); ${L('"socket-released chan=" + channel.chan')}`],
    [
      "Effect.ensuring(Effect.sync(() => channel.close())),\n      );\n    };\n\n    const open",
      `Effect.ensuring(Effect.sync(() => { ${L('"served-end " + open.kind + " chan=" + channel.chan')} channel.close(); })),\n      );\n    };\n\n    const open`,
    ],
  ],
  "/src/ws.ts": [
    [
      "const clientAnalyticsProps = readClientAnalyticsProps(request);",
      `const clientAnalyticsProps = readClientAnalyticsProps(request); ${L('"client " + session.sessionId + " " + JSON.stringify(clientAnalyticsProps)')}`,
    ],
    [
      "sessions.markConnected(session.sessionId)",
      `sessions.markConnected(session.sessionId).pipe(Effect.tap(() => ${E('"connected " + session.sessionId + " live=" + (globalThis.__proveLive = (globalThis.__proveLive ?? 0) + 1)')}))`,
    ],
    [
      "() => sessions.markDisconnected(session.sessionId)",
      `() => sessions.markDisconnected(session.sessionId).pipe(Effect.tap(() => ${E('"disconnected " + session.sessionId + " live=" + (--globalThis.__proveLive)')}))`,
    ],
  ],
};
edits["/gateway/GatewayLink.ts"].push([
  "fullest?.fail(",
  `${L('"queue-full " + Math.round(total / 1048576) + " MiB, connections " + sockets.size')} fullest?.fail(`,
]);
if (nofix) {
  edits["/gateway/GatewayLink.ts"].push([
    'if (channel.readyState === "open" || ws.isRead) return;',
    "return;",
  ]);
  edits["packages/shared/src/rtc/dataChannelSocket.ts"] = [
    ["if (!this.read) {\n        this.unreadCost", "if (false) {\n        this.unreadCost"],
    ["if (!this.read) {\n      this.inbox = [];", "if (false) {\n      this.inbox = [];"],
  ];
}
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const path = url.split("?")[0];
    const file = Object.keys(edits).find((end) =>
      path.endsWith(
        end.startsWith("packages/") ? end : "apps/server/src" + end.replace("/src", ""),
      ),
    );
    if (file === undefined) return loaded;
    let source = String(loaded.source);
    for (const [from, to] of edits[file]) {
      if (source.split(from).length !== 2)
        throw new Error(`hook: ${source.split(from).length - 1} matches in ${file} for ${from}`);
      source = source.replace(from, () => to);
    }
    return { ...loaded, source };
  },
});
