// One round on the rpc channel of a fresh server: serial round trips and parallel large answers, plus Node's CPU for
// each (werift, the client, is slower than the server, so the server's own cost shows there). Prints one JSON line.
import * as L from "../common/lib.ts";
import { clientOn } from "./rpc.ts";
import fs from "node:fs";
const proxy = await L.startProxy();
const p = await L.prodPair(L.mintLink("a", ["--ttl", "10m"]), "bench");
if (!p.ok) throw new Error(L.describeError(p.error));
const o = await L.prodDial(p.value, "bench", { rpc: false });
if (!o.ok) throw new Error(L.describeError(o.error));
let bytes = 0;
o.value.peer.channel.addEventListener("message", (e: any) => (bytes += e.data.length));
const c = await clientOn(o.value.peer.channel);
const pid = L.nodePidOf("a")!;
const cpu = () => {
  const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return (Number(f[11]) + Number(f[12])) * 10;
}; // ms, 100 Hz
const must = async (m: string) => {
  const r = await c.call(m);
  if (!r.ok) throw new Error(r.error);
};
for (let i = 0; i < 3000; i++) await must("server.probe"); // warm up both sides
for (let i = 0; i < 100; i++) await must("server.getConfig");
await L.sleep(1500);
const N = 6000,
  times: number[] = [];
const c0 = cpu();
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const t = performance.now();
  await must("server.probe");
  times.push(performance.now() - t);
}
const serial = performance.now() - t0,
  c1 = cpu();
times.sort((a, b) => a - b);
bytes = 0;
const M = 1200;
let next = 0;
const c2 = cpu();
const t1 = performance.now();
await Promise.all(
  Array.from({ length: 16 }, async () => {
    while (next < M) {
      next++;
      await must("server.getConfig");
    }
  }),
);
const bulk = performance.now() - t1,
  c3 = cpu();
const r = (x: number) => Math.round(x * 1000) / 1000;
console.log(
  "BENCH " +
    JSON.stringify({
      meanMs: r(serial / N),
      p50: r(times[N / 2]!),
      p95: r(times[Math.floor(N * 0.95)]!),
      cpuMsPer1000: r(((c1 - c0) / N) * 1000),
      MBps: r(bytes / 1e6 / (bulk / 1000)),
      callsPerS: r(M / (bulk / 1000)),
      bulkCpuMs: c3 - c2,
      answerKB: r(bytes / M / 1000),
      load: fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0],
    }),
);
await c.close();
o.value.peer.close();
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxy.close();
proxy.closeAllConnections?.();
process.exit(0);
