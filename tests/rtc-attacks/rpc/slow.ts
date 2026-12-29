// A server that takes DELAY more seconds until it accepts commands (rpc/hook.mjs), met by the production connection
// stack: a client that was connected when the server restarted, and one opened meanwhile. rpc/run.sh slow; DELAYS="10 40".
import * as L from "../common/lib.ts";
import { realClient, show, waitFor } from "./client.ts";
import { execFileSync } from "node:child_process";
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const events = () =>
  log
    .fresh()
    .split("\n")
    .filter((l) => l.startsWith("[prove] "))
    .map((l) => {
      const [, at, ...rest] = l.split(" ");
      return {
        at: Number(at),
        what: rest
          .join(" ")
          .replace(/ [0-9a-f-]{36}/, "")
          .replace(/^client .*/, "client"),
      };
    });
const proxy = await L.startProxy();
const pair = async (label: string) => {
  const p = await L.prodPair(L.mintLink("a", ["--ttl", "20m", "--label", label]), label, { label });
  if (!p.ok) throw new Error(L.describeError(p.error));
  return p.value as L.Pairing;
};
const before = await pair("before"),
  during = await pair("during");
let failures = 0;
for (const delay of (process.env.DELAYS ?? "10 40").split(" ").map(Number)) {
  const a = await realClient(before, "before");
  await a.until("connected", 60_000);
  log.start();
  const n = a.seen.length;
  const pid = L.pidOf("a");
  const t = Date.now();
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
      NODE_ARGS: `--import file://${import.meta.dirname}/hook.mjs?delay=${delay * 1000}`,
    },
  });
  const has = (w: string) => events().find((e) => e.what.startsWith(w));
  await waitFor(() => has("hello") !== undefined, 60_000);
  await L.sleep(300);
  const booted = events().findIndex((e) => e.what.startsWith("hello")); // earlier events are the old Node's
  // What a direct client meets: its HTTP requests, /ws included, wait for the same moment.
  let direct: number | undefined;
  void fetch(`http://127.0.0.1:${L.PORTS.a}/api/auth/session`)
    .then((r) => r.text())
    .then(
      () => (direct = Date.now()),
      () => undefined,
    );
  const b = await realClient(during, "during");
  const s = (at?: number) => (at === undefined ? "never" : `${((at - t) / 1000).toFixed(1)}s`);
  const done: Record<string, number | undefined> = {};
  const track = async (name: string, c: typeof a) => {
    await waitFor(() => c.phase() !== "connected", 1);
    const ms = await c.until("connected", (delay + 90) * 1000);
    done[name] = ms === undefined ? undefined : Date.now();
  };
  await waitFor(() => a.phase() !== "connected" || a.seen.length > n + 1, 15_000);
  await Promise.all([track("before", a), track("during", b)]);
  const probes = [await a.rpc("server.getConfig"), await b.rpc("server.getConfig")];
  await waitFor(
    () => has("accepts-commands") !== undefined && direct !== undefined,
    (delay + 30) * 1000,
  );
  await L.sleep(3000); // stale channels end
  console.log(`\n== delay ${delay} s (times from the SIGTERM)`);
  const hello = has("hello")!;
  console.log(
    `server: HELLO ${s(hello.at)} (${hello.what.split(" ")[1]} ms after Node's start), startup held ${s(has("startup-held")?.at)}, accepts commands ${s(has("accepts-commands")?.at)}`,
  );
  console.log(
    `client connected before the restart: connected again ${s(done.before)}; ${show(a.seen.slice(n).map((x) => ({ ...x, at: x.at + a.t0 - t })))}`,
  );
  console.log(
    `client opened after HELLO (${s(b.t0)}): connected ${s(done.during)}; ${show(b.seen.map((x) => ({ ...x, at: x.at + b.t0 - t })))}`,
  );
  console.log(`direct HTTP request sent with it: answered ${s(direct)}`);
  console.log(`RPCs afterwards: ${probes.map((p) => p.ok || p.error)}`);
  console.log(
    `channels: ${events()
      .slice(booted)
      .filter((e) =>
        /^(open rpc|connected|disconnected|served-end rpc|socket-released)/.test(e.what),
      )
      .map((e) => `${e.what} ${s(e.at)}`)
      .join("; ")}`,
  );
  console.log(
    `gateway: peers ended ${JSON.stringify(log.ended().map((e) => e.reason))}; Node starts ${events().filter((e) => e.what.startsWith("hello")).length}; ${log
      .fresh()
      .split("\n")
      .filter((l) => /^f10-gateway: Node/.test(l))
      .join(" / ")}`,
  );
  await a.close();
  await b.close();
  await L.sleep(1500);
  const open = events()
      .slice(booted)
      .filter((e) => e.what.startsWith("open rpc")).length,
    ended = events()
      .slice(booted)
      .filter((e) => e.what.startsWith("served-end rpc")).length;
  const ok = open > 0 && open === ended;
  if (!ok) failures++;
  const last = events().findLast((e) => /connected/.test(e.what))?.what;
  console.log(
    `server ready after ${delay} s: every rpc channel ended with its peer | as many ended as opened | opened ${open}, ended ${ended}; ${last} | ${ok ? "PASS" : "FAIL"}`,
  );
}
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxy.close();
proxy.closeAllConnections?.();
process.exit(failures ? 1 : 0);
