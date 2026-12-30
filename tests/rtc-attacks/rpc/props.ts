// What must hold for the gateway's rpc channel, against a real gateway and Node: scopes, revocation, expiry, connected
// state, client metadata, release on an abrupt close, reconnects. rpc/run.sh props.
import * as L from "../common/lib.ts";
import { realClient, show, watched, waitFor } from "./client.ts";
import { spawn, execFileSync } from "node:child_process";
import { ORCHESTRATION_PROTOCOL_QUERY_PARAM } from "@t3tools/contracts/environment";
let failures = 0;
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined; // include "^real client", others need it
const row = async (name: string, f: () => Promise<{ pass: boolean; seen: string }>) => {
  if (only && !only.test(name)) return;
  let r;
  try {
    r = await f();
  } catch (e: any) {
    r = { pass: false, seen: `threw ${L.describeError(e)}` };
  }
  if (!r.pass) failures++;
  console.log(`${name} | ${r.seen} | ${r.pass ? "PASS" : "FAIL"}`);
};
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const proved = () =>
  log
    .fresh()
    .split("\n")
    .filter((l) => l.startsWith("[prove] "))
    .map((l) => {
      const [, at, ...rest] = l.split(" ");
      return { at: Number(at), what: rest.join(" ") };
    });
const proxy = await L.startProxy();
const pair = async (label: string, scopes?: string) => {
  const p = await L.prodPair(
    L.mintLink("a", ["--ttl", "20m", "--label", label, ...(scopes ? ["--scopes", scopes] : [])]),
    label,
    { label },
  );
  if (!p.ok) throw new Error(`pair ${label}: ${L.describeError(p.error)}`);
  return p.value as L.Pairing;
};
const connected = (label: string) =>
  L.devices("a").clientSessions.find((s) => s.client.label === label)?.connected;
const project = (root: string) => ({
  type: "project.create",
  commandId: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  title: "p",
  workspaceRoot: root,
  createWorkspaceRootIfMissing: true,
});
const HOME = `${L.baseDir("a")}/home`;
log.start();

const full = await pair("full"),
  limited = await pair("limited", "orchestration:read"),
  operator = await pair(
    "operator",
    "orchestration:read,orchestration:operate,source-control:write",
  );
let a: Awaited<ReturnType<typeof realClient>>;
await row("real client connects and runs RPCs", async () => {
  a = await realClient(full, "full");
  const ms = await a.until("connected", 30_000);
  const reads = [
    await a.rpc("server.getConfig"),
    await a.rpc("server.probe"),
    await a.rpc("server.getSettings"),
  ];
  const write = await a.rpc("server.updateSettings", { patch: { environmentName: "proved" } });
  const back = await a.rpc("server.getSettings");
  return {
    pass:
      ms !== undefined &&
      reads.every((r) => r.ok) &&
      write.ok &&
      back.value?.environmentName === "proved",
    seen: `connected in ${ms} ms; reads ${reads.map((r) => r.ok)}; write ${write.ok || write.error}; read back ${back.value?.environmentName}`,
  };
});
await row("client metadata reaches the route", async () => {
  const seen =
    proved()
      .filter((l) => l.what.startsWith("client "))
      .at(-1)?.what ?? "";
  const s = L.devices("a").clientSessions.find((x) => x.client.label === "full")!;
  return {
    pass: seen.includes(s.sessionId) && /9\.9\.9-prove/.test(seen) && /"surface":"web"/.test(seen),
    seen: `${seen.replace(s.sessionId, "<own session>")}; device list ${JSON.stringify(s.client)}`,
  };
});
await row("limited scopes: orchestration:read only", async () => {
  const c = await realClient(limited, "limited");
  const ms = await c.until("connected", 30_000);
  const read = await c.rpc("server.getConfig"),
    write = await c.rpc("server.updateSettings", { patch: { environmentName: "stolen" } }),
    create = await c.rpc("projects.mutate", project(`${HOME}/x`)),
    diag = await c.rpc("server.getProcessDiagnostics");
  await c.close();
  return {
    pass:
      ms !== undefined &&
      read.ok &&
      [write, create, diag].every((r) => /missing required scope/.test(r.error ?? "")),
    seen: `connected ${ms !== undefined}; read ${read.ok}; ${[write, create, diag].map((r) => r.error ?? "ALLOWED").join(" / ")}`,
  };
});
await row("folder check: operate without providers:manage", async () => {
  const c = await realClient(operator, "operator");
  await c.until("connected", 30_000);
  // The workflows folder (its files run as programs) and a hidden folder of the home.
  const flows = await c.rpc("projects.mutate", project(L.baseDir("a"))),
    plain = await c.rpc("projects.mutate", project(`${HOME}/plain`)),
    admin = await a.rpc("projects.mutate", project(L.baseDir("a")));
  const clone = await c.rpc("sourceControl.cloneRepository", {
      remoteUrl: "file:///nowhere/repo.git",
      destinationPath: `${HOME}/.config/evil`,
    }),
    cloneAdmin = await a.rpc("sourceControl.cloneRepository", {
      remoteUrl: "file:///nowhere/repo.git",
      destinationPath: `${HOME}/.config/evil`,
    });
  await c.close();
  const refused = (r: { error?: string }) =>
    /missing required scope: providers:manage/.test(r.error ?? "");
  return {
    pass:
      refused(flows) &&
      refused(clone) &&
      plain.ok &&
      admin.ok &&
      !cloneAdmin.ok &&
      !/scope/.test(cloneAdmin.error ?? ""),
    seen: `project over the workflows folder: ${flows.error ?? "ALLOWED"}; clone into ~/.config: ${clone.error ?? "ALLOWED"}; plain folder ${plain.ok || plain.error}; full device: project ${admin.ok || admin.error}, clone gets past the check (${cloneAdmin.error?.slice(0, 80)})`,
  };
});
await row("an admin's direct ticket in the query changes nothing", async () => {
  const bearer = L.nodeCli("a", [
    "auth",
    "session",
    "issue",
    "--token-only",
    "--ttl",
    "10m",
    "--label",
    "direct-admin",
  ]).trim();
  const issued: any = await fetch(`http://127.0.0.1:${L.PORTS.a}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
  }).then((r) => r.json());
  const { D } = L;
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const pins = limited.pins;
  const peer: any = await L.run(
    D.dial({
      environmentId: limited.environmentId,
      pins,
      keys: limited.keys,
      query: `${L.QUERY}&wsTicket=${encodeURIComponent(issued.ticket)}&token=${bearer}`,
      saveStun: () => Effect.void,
    }).pipe(Effect.provide(Layer.mergeAll(L.httpFor("limited"), L.peerLayer()))),
  );
  const got: string[] = [];
  peer.channel.addEventListener("message", (e: any) => got.push(String(e.data)));
  peer.channel.send(
    JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "server.updateSettings",
      payload: { patch: { environmentName: "stolen" } },
      headers: [],
    }),
  );
  await waitFor(() => got.some((m) => m.includes('"Exit"')), 8000);
  peer.close();
  const direct = await new Promise<string>((res) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${L.PORTS.a}/ws?${L.QUERY}&wsTicket=${encodeURIComponent(issued.ticket)}`,
    );
    ws.onopen = () => {
      res("opens");
      ws.close();
    };
    ws.onerror = () => res("refused");
  });
  const name = (await a.rpc("server.getSettings")).value?.environmentName;
  return {
    pass:
      typeof issued.ticket === "string" &&
      got.some((m) => /missing required scope/.test(m)) &&
      name === "proved" &&
      direct === "opens",
    seen: `reply ${got.find((m) => m.includes("Exit"))?.slice(0, 220)}; name still ${name}; control: the same ticket on the listener ${direct}`,
  };
});
await row("incompatible client: no protocol in the query", async () => {
  // The gateway refuses it in its answer, so Node never sees the channel (its own 426 is a second line).
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  let e = "CONNECTED";
  try {
    await L.run(
      L.D.dial({
        environmentId: full.environmentId,
        pins: full.pins,
        keys: full.keys,
        query: L.QUERY.replace(ORCHESTRATION_PROTOCOL_QUERY_PARAM, "x"),
        saveStun: () => Effect.void,
      }).pipe(Effect.provide(Layer.mergeAll(L.httpFor("full"), L.peerLayer()))),
    );
  } catch (x) {
    e = L.describeError(x);
  }
  return {
    pass: /refusal=orchestration_protocol_incompatible/.test(e) && a.phase() === "connected",
    seen: `${e}; the device's other connection ${a.phase()}`,
  };
});
const two = await pair("two");
await row("connected state counts connections", async () => {
  const s0 = connected("two");
  const x = await watched(two, "two");
  await L.sleep(300);
  const s1 = connected("two");
  const y = await watched(two, "two");
  await L.sleep(300);
  x.peer.close();
  await L.sleep(700);
  const s2 = connected("two");
  y.peer.close();
  await L.sleep(700);
  const s3 = connected("two");
  return {
    pass: s0 === false && s1 === true && s2 === true && s3 === false,
    seen: `before ${s0}, one ${s1}, one of two closed ${s2}, both closed ${s3}`,
  };
});
await row("client closes its connection: released on the server", async () => {
  const mark = proved().length;
  const x = await watched(two, "two");
  await waitFor(
    () =>
      proved()
        .slice(mark)
        .some((l) => l.what.startsWith("connected")),
    3000,
  );
  const t = Date.now();
  x.peer.close();
  await waitFor(
    () =>
      proved()
        .slice(mark)
        .some((l) => l.what.startsWith("served-end rpc")),
    5000,
  );
  const l = proved()
    .slice(mark)
    .filter((l) => l.at >= t);
  const live = l.find((x) => x.what.startsWith("disconnected"));
  return {
    pass: ["disconnected", "socket-released", "served-end rpc"].every((w) =>
      l.some((x) => x.what.startsWith(w)),
    ),
    seen:
      l.map((x) => `${x.what.replace(/ [0-9a-f-]{36}/, "")} +${x.at - t} ms`).join(", ") +
      (live ? "" : " NO DISCONNECT"),
  };
});
await row("client process killed (no goodbye): released on the server", async () => {
  const mark = proved().length;
  const link = L.mintLink("a", ["--ttl", "20m", "--label", "killed"]);
  const child = spawn(process.execPath, [`${import.meta.dirname}/child.ts`, link], {
    stdio: ["ignore", "pipe", "inherit"],
    env: process.env,
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await waitFor(() => out.includes("up"), 20_000);
  const before = connected("killed");
  const t = Date.now();
  child.kill("SIGKILL");
  const ok = await waitFor(
    () =>
      proved()
        .slice(mark)
        .some((l) => l.what.startsWith("served-end rpc")),
    90_000,
  );
  const l = proved()
    .slice(mark)
    .filter((l) => l.at >= t);
  await L.sleep(300);
  return {
    pass:
      ok &&
      before === true &&
      connected("killed") === false &&
      l.some((x) => x.what.startsWith("disconnected")),
    seen: `connected before ${before}; ${l
      .filter((x) => /released|disconnected|served-end/.test(x.what))
      .map((x) => `${x.what.replace(/ [0-9a-f-]{36}/, "")} +${((x.at - t) / 1000).toFixed(1)} s`)
      .join(", ")}; connected after ${connected("killed")}`,
  };
});
const victim = await pair("victim"),
  victim2 = await pair("victim2");
await row("revoke closes the live channel", async () => {
  const x = await watched(victim, "victim");
  const c = await realClient(victim2, "victim2");
  await c.until("connected", 30_000);
  const t = Date.now();
  L.revoke("a", L.sessionOf("a", "victim")!);
  L.revoke("a", L.sessionOf("a", "victim2")!);
  await waitFor(() => x.got.close !== undefined, 5000);
  const n = c.seen.length;
  await waitFor(() => c.phase() === "blocked", 20_000);
  const again = await L.prodDial(victim, "victim");
  const seen = `close code ${x.got.close?.code} "${x.got.close?.reason}" ${x.got.close ? x.got.close.at - t : "-"} ms after the revoke command started; real client: ${show(c.seen.slice(Math.max(0, n - 1)))}; dial again ${again.ok ? "WORKS" : L.describeError(again.error)}; other device ${a.phase()}`;
  await c.close();
  return { pass: x.got.close?.code === 1006 && !again.ok && a.phase() === "connected", seen };
});
const expiring = await pair("expiring");
await row("session expiry (Node's clock, 12 s) closes the live channel", async () => {
  const mark = proved().length;
  const x = await watched(expiring, "expiring");
  await waitFor(
    () =>
      proved()
        .slice(mark)
        .some((l) => l.what.startsWith("connected")),
    3000,
  );
  const up = Date.now();
  await waitFor(() => x.got.close !== undefined, 20_000);
  await L.sleep(200);
  const l = proved().slice(mark);
  return {
    pass:
      x.got.close?.code === 1006 &&
      a.phase() === "connected" &&
      l.some((y) => y.what.startsWith("disconnected")) &&
      x.got.close.at - up > 5000,
    seen: `close code ${x.got.close?.code} "${x.got.close?.reason}" ${((x.got.close?.at ?? 0) - up) / 1000} s after it connected; server: ${l.map((y) => y.what.replace(/ [0-9a-f-]{36}/, "").replace(/^client.*/, "client")).join(", ")}; other device ${a.phase()}`,
  };
});
await row("Node killed: the client reconnects by itself", async () => {
  const n = a.seen.length;
  const pid = L.nodePidOf("a")!;
  const t = Date.now();
  process.kill(pid, "SIGKILL");
  await waitFor(() => a.phase() !== "connected", 10_000);
  const ms = await a.until("connected", 60_000);
  const total = Date.now() - t;
  const ok = await a.rpc("server.getConfig");
  return {
    pass: ms !== undefined && ok.ok && L.nodePidOf("a") !== pid,
    seen: `connected again ${total} ms after the kill; ${show(a.seen.slice(n))}`,
  };
});
await row("whole gateway restarted: the client reconnects by itself", async () => {
  const n = a.seen.length;
  const pid = L.pidOf("a");
  const t = Date.now();
  process.kill(pid, "SIGTERM");
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  await waitFor(gone, 15_000);
  execFileSync(`${import.meta.dirname}/../common/server-restart.sh`, ["a"], { env: process.env });
  const ms = await a.until("connected", 90_000);
  const ok = await a.rpc("server.getConfig");
  return {
    pass: ms !== undefined && ok.ok,
    seen: `connected again ${Date.now() - t} ms after SIGTERM; ${show(a.seen.slice(n))}`,
  };
});
await a!.close();
await row("nothing left connected; no server defects", async () => {
  await waitFor(() => !L.devices("a").clientSessions.some((s) => s.connected), 5000);
  await L.sleep(300);
  const live = proved()
    .filter((l) => /^(dis)?connected/.test(l.what))
    .at(-1)
    ?.what.replace(/ [0-9a-f-]{36}/, "");
  const bad = [
    ...new Set(
      log
        .fresh()
        .split("\n")
        .filter((l) => /ended with an error|Defect|Unhandled|Closed a device/.test(l)),
    ),
  ];
  return {
    pass:
      !L.devices("a").clientSessions.some((s) => s.connected) &&
      live === "disconnected live=0" &&
      bad.length === 0,
    seen: `last: ${live}; warnings: ${bad.length ? bad.slice(0, 4).join(" // ").slice(0, 500) : "none"}`,
  };
});
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxy.close();
proxy.closeAllConnections?.();
process.exit(failures ? 1 : 0);
