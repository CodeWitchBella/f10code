// A paired device floods its rpc channel while the server can't serve it yet (rpc/hook.mjs delay): under the 64 MiB
// budget and closing, then over it. Another device waits beside it. Then large messages on a served channel.
// rpc/run.sh flood; CONTROL=1 takes the protection away in memory, so the memory and limit rows must FAIL.
import * as L from "../common/lib.ts";
import { realClient, show, watched, waitFor } from "./client.ts";
import { execFileSync } from "node:child_process";
let failures = 0;
const row = (name: string, pass: boolean, seen: string) => {
  if (!pass) failures++;
  console.log(`${name} | ${seen} | ${pass ? "PASS" : "FAIL"}`);
};
const DELAY = Number(process.env.DELAY ?? 45);
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const events = () =>
  log
    .fresh()
    .split("\n")
    .filter((l) => l.startsWith("[prove] "))
    .map((l) => {
      const [, at, ...rest] = l.split(" ");
      return { at: Number(at), what: rest.join(" ") };
    });
const has = (w: string) => events().find((e) => e.what.startsWith(w));
const heaps = () =>
  events()
    .filter((e) => e.what.startsWith("mem "))
    .map((e) => ({
      at: e.at,
      heap: Number(/heap=(\d+)/.exec(e.what)![1]),
      rss: Number(/rss=(\d+)/.exec(e.what)![1]),
    }));
const heapNow = async () => {
  const t = Date.now();
  await waitFor(() => heaps().some((h) => h.at > t + 1000), 6000);
  return heaps().at(-1)!;
};
const proxy = await L.startProxy();
const pair = async (label: string) => {
  const p = await L.prodPair(L.mintLink("a", ["--ttl", "20m", "--label", label]), label, { label });
  if (!p.ok) throw new Error(L.describeError(p.error));
  return p.value as L.Pairing;
};
const flooder = await pair("flooder"),
  other = await pair("other");
const pid = L.pidOf("a");
log.start();
process.kill(pid, "SIGTERM");
await waitFor(() => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}, 15_000);
execFileSync(`${import.meta.dirname}/../common/server-restart.sh`, ["a"], {
  env: {
    ...process.env,
    NODE_ARGS: `--expose-gc --import file://${import.meta.dirname}/hook.mjs?delay=${DELAY * 1000}&mem=1${L.CONTROL ? "&nofix=1" : ""}`,
  },
});
await waitFor(() => has("hello") !== undefined, 60_000);
await L.sleep(1000);
const o = await realClient(other, "other");
const calm = await watched(flooder, "flooder"); // the same device's other connection
// As a real client does; without it the gateway drops the idle peer after 60 s.
const pings = setInterval(() => calm.ws.readyState === 1 && calm.ws.send('{"_tag":"Ping"}'), 5000);
const base = await heapNow();
const MB = 1024 * 1024,
  junk = "x".repeat(MB);
/** Sends whole 1 MiB messages with the production socket until `mib` left this client or it closed. */
const flood = async (x: Awaited<ReturnType<typeof watched>>, mib: number) => {
  const t = Date.now();
  let sent = 0;
  for (; sent < mib && x.got.close === undefined; sent++) {
    x.ws.send(junk);
    while (x.ws.bufferedAmount > 2 * MB && x.got.close === undefined) await L.sleep(2);
  }
  await waitFor(() => x.ws.bufferedAmount === 0 || x.got.close !== undefined, 15_000);
  return { sent, s: (Date.now() - t) / 1000 };
};
const near = (h: number) => h < base.heap + 15;
const f1 = await watched(flooder, "flooder");
const r1 = await flood(f1, 45);
const up1 = await heapNow();
f1.peer.close();
await L.sleep(1500);
const down1 = await heapNow();
row(
  "flood under the budget, then close: Node drops it",
  up1.heap > base.heap + 35 && near(down1.heap),
  `sent ${r1.sent} MiB in ${r1.s.toFixed(0)} s; live heap ${base.heap} -> ${up1.heap} -> after the close ${down1.heap} MiB (rss ${base.rss} -> ${up1.rss} -> ${down1.rss})`,
);
const f2 = await watched(flooder, "flooder");
const r2 = await flood(f2, 80);
const code = f2.got.close?.code;
const at = has("queue-full")?.what;
const during = await heapNow();
if (!f2.got.close) f2.peer.close();
await L.sleep(1500);
const down2 = await heapNow();
row(
  "reconnect and flood over the budget: only that connection closes",
  code !== undefined && at !== undefined && calm.got.close === undefined && near(down2.heap),
  `closed after ${r2.sent} MiB in ${r2.s.toFixed(0)} s, code ${code ?? "NOT CLOSED"}; server: ${at ?? "no limit"}; the device's other connection ${calm.ws.readyState === 1 ? "open" : "CLOSED"}; live heap ${during.heap}, then ${down2.heap} MiB; peak ${Math.max(...heaps().map((h) => h.heap))}`,
);
row(
  "all of this happened before the server was ready",
  has("accepts-commands") === undefined,
  `${((Date.now() - has("hello")!.at) / 1000).toFixed(0)} s after HELLO, held for ${DELAY}`,
);
// A large but allowed request while the server still can't answer.
let early: string | undefined;
const e1 = await watched(other, "other");
e1.ws.addEventListener("message", (e: any) => {
  if (String(e.data).includes('"Exit"')) early ??= String(e.data).slice(0, 90);
});
if (has("accepts-commands") === undefined)
  e1.ws.send(
    JSON.stringify({
      _tag: "Request",
      id: "7",
      tag: "server.probe",
      payload: { junk: "y".repeat(20 * MB) },
      headers: [],
    }),
  );
await waitFor(() => has("accepts-commands") !== undefined, (DELAY + 30) * 1000);
const ready = has("accepts-commands")!.at;
await o.until("connected", 60_000);
const connectedAt = Date.now();
const ok = await o.rpc("server.getConfig");
row(
  "another device connects once the server is ready",
  ok.ok,
  `${((connectedAt - ready) / 1000).toFixed(1)} s after readiness; ${show(o.seen)}`,
);
await waitFor(() => early !== undefined, 20_000);
row(
  "a 20 MiB request sent before readiness is answered after it",
  /Success/.test(early ?? ""),
  early ?? "no answer",
);
calm.ws.send(
  JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] }),
);
await waitFor(() => calm.got.messages.some((m) => m.includes('"Exit"')), 10_000);
row(
  "the flooding device's other connection is served",
  calm.got.messages.some((m) => m.includes('"Exit"')),
  `${calm.got.messages.find((m) => m.includes('"Exit"'))?.slice(0, 90) ?? "no answer"}`,
);
for (const mib of [40, 70]) {
  const x = await watched(other, "other");
  const t = Date.now();
  const got = () => x.got.messages.find((m) => m.includes('"Exit"'));
  x.ws.send(
    JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] }),
  );
  await waitFor(() => got() !== undefined, 10_000);
  x.got.messages.length = 0; // served
  x.ws.send(
    JSON.stringify({
      _tag: "Request",
      id: "2",
      tag: "server.probe",
      payload: { junk: "z".repeat(mib * MB) },
      headers: [],
    }),
  );
  await waitFor(() => got() !== undefined || x.got.close !== undefined, 60_000);
  row(
    `one ${mib} MiB message on a served channel`,
    /Success/.test(got() ?? ""),
    `${got()?.slice(0, 90) ?? `closed ${x.got.close?.code}`} after ${((Date.now() - t) / 1000).toFixed(1)} s; other device's client ${o.phase()}`,
  );
  x.peer.close();
}
clearInterval(pings);
await o.close();
calm.peer.close();
e1.peer.close();
await L.sleep(1500);
const end = await heapNow();
const boot = events().findIndex((e) => e.what.startsWith("hello"));
const n = (w: string) =>
  events()
    .slice(boot)
    .filter((e) => e.what.startsWith(w)).length;
row(
  "everything released",
  n("open rpc") === n("served-end rpc") && L.nodePidOf("a") !== undefined,
  `rpc channels opened ${n("open rpc")}, ended ${n("served-end rpc")}; live heap ${end.heap} MiB; Node starts ${n("hello")}; warnings: ${
    [
      ...new Set(
        log
          .fresh()
          .split("\n")
          .filter((l) => /Closed a device|ended with an error|queue_full/.test(l)),
      ),
    ]
      .slice(0, 3)
      .join(" // ")
      .slice(0, 300) || "none"
  }`,
);
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxy.close();
proxy.closeAllConnections?.();
process.exit(failures ? 1 : 0);
