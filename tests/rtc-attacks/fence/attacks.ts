// Attacks on a packaged, fenced f10-gateway (SERVER_ARCHIVE=<dir>), driven over its parent
// fd as the desktop does. Groups "link", "faults" and "reach" put a hostile Node behind the fence
// (hostile-node.mjs); "server" runs the archive's own server. One line per row in $RUN/results-fence.txt.
// CONTROL=1: a row that has a control loses its attack or its defence, and must say FAIL.
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import * as L from "../common/lib.ts";
import * as N from "../http/packaged.ts";
import * as T from "../http/lib.ts";
const { sleep, P, CONTROL } = L;

const OUT = `${L.H}/results-fence.txt`;
fs.writeFileSync(
  OUT,
  `# Fence suite, ${new Date().toISOString()}${CONTROL ? ", CONTROLS: rows must FAIL" : ""}\n# name | expected | observed | verdict\n`,
);
const part = (name: string) => (process.env.PART ?? name) === name;
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined;
let failures = 0;
type R = { pass: boolean | "RECORDED"; observed: string };
/** `noControl`: why the row has none; it is skipped under CONTROL=1. */
async function row(name: string, expected: string, fn: () => Promise<R>, noControl?: string) {
  if ((ONLY && !ONLY.test(name)) || (CONTROL && noControl)) return;
  let r: R;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, observed: `harness error: ${L.describeError(e)}` };
    console.error(name, (e as any)?.stack ?? e);
  }
  const verdict = r.pass === "RECORDED" ? "RECORDED" : r.pass ? "PASS" : "FAIL";
  if (verdict === "FAIL") failures++;
  const line = `${name} | ${expected} | ${r.observed} | ${verdict}`;
  fs.appendFileSync(OUT, line + "\n");
  console.log(line);
}
const until = async (ok: () => boolean | Promise<boolean>, ms: number) => {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) if (await ok()) return true;
  return false;
};
const err = (o: L.Outcome) => (o.ok ? "succeeded" : L.describeError(o.error));
const code = (o: L.Outcome) => (o.ok ? "ok" : String(o.error?.code ?? L.describeError(o.error)));

// ------------------------------------------------------------------- setup
const ENV_ID = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";
const base = L.baseDir("a"),
  CTL = `${base}/ctl.sock`;
const HOSTILE = !part("server");
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
/** One request to the hostile Node. */
const ctl = (op: string, args: object = {}) =>
  new Promise<any>((resolve, reject) => {
    const c = net.connect(CTL, () => c.write(JSON.stringify({ op, ...args }) + "\n"));
    let text = "";
    c.on("data", (d) => (text += d))
      .on("error", reject)
      .on("end", () => resolve(text ? JSON.parse(text) : undefined));
  });
const nodeId = () =>
  ctl("ping").then(
    (r) => r.pid as number,
    () => 0,
  );
/** Runs `attack`, then waits for the gateway to replace Node; false when it never did. */
const restartsNode = async (attack: () => Promise<unknown>, ms = 25_000) => {
  const before = await nodeId();
  await attack().catch(() => undefined);
  return until(async () => {
    const now = await nodeId();
    return now !== 0 && now !== before && ready();
  }, ms);
};
const ready = async () => (await ctl("seen").catch(() => [])).some((f: any) => f.type === 7);
const opens = async () =>
  (await ctl("seen"))
    .filter((f: any) => f.type === 2)
    .map((f: any) => ({ chan: f.chan, ...JSON.parse(f.text) }));

const REAL_SERVER = [
  `${N.DIR}/t3`,
  "serve",
  "--base-dir",
  base,
  "--port",
  String(L.PORTS.a),
  "--host",
  "0.0.0.0",
];
const HOSTILE_ENV = { CTL, ENV_ID, OP: String(ORCHESTRATION_PROTOCOL_VERSION) };
const HOSTILE_NODE = [process.execPath, `${import.meta.dirname}/hostile-node.mjs`];
await N.start(
  HOSTILE
    ? { node: HOSTILE_NODE, env: HOSTILE_ENV }
    : // N2: every way to ask this server for a listener others can reach.
      { node: REAL_SERVER, env: { T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" } },
);
if (HOSTILE && !(await until(ready, 10_000)))
  throw new Error("the hostile Node never got its SESSIONS");
let gatewayPid = L.pidOf("a");
const alive = () => L.pidOf("a") === gatewayPid && fs.existsSync(`/proc/${gatewayPid}`);
const LIMITED = "orchestration:read,access:read";
const pair = async (actor: string, scopes?: string) => {
  const o = await L.prodPair(
    L.mintLink("a", ["--ttl", "30m", ...(scopes ? ["--scopes", scopes] : [])]),
    actor,
  );
  if (!o.ok) throw new Error(`pairing ${actor} failed: ${err(o)}`);
  return o.value as L.Pairing;
};
const dial = async (p: L.Pairing, actor: string, opts: L.PeerOptions = {}) => {
  const o = await L.prodDial(p, actor, { ...opts, rpc: false });
  if (!o.ok) throw new Error(`dial ${actor} failed: ${err(o)}`);
  return o.value.peer as any;
};
const refusedAs = async (p: L.Pairing, actor: string) => {
  const o = await L.prodDial(p, actor, { rpc: false });
  if (o.ok) o.value.peer.close();
  return err(o);
};
const closed = (peer: any) =>
  peer.channel.readyState !== "open" || peer.pc.connectionState !== "connected";
/** Every device and open link in the state file, keys and mailboxes included. Compare it, never print it. */
const authority = () => {
  const s = L.readState("a");
  return JSON.stringify({
    devices: s.devices.map(({ lastConnectedAt: _, ...d }: any) => d),
    links: s.pairingLinks,
  });
};
const deviceOf = (label: string) => L.readState("a").devices.find((d: any) => d.label === label);
const dev = (p: L.Pairing) => ({
  env: p.environmentId,
  to: p.pins.keys,
  mb: p.pins.mailbox as string,
  k: p.keys as any,
});
/** A raw signed offer over the parent fd; the verified answer, or null when dropped. */
const rawOffer = async (p: L.Pairing, sdp: string) => {
  const d = dev(p);
  const { frame } = await L.sealOffer({
    typ: "offer",
    env: d.env,
    to: d.to,
    sender: d.k,
    sdp,
    reply: P.newReplyTopic(),
  });
  const reply = await N.request({ op: "signal", topic: d.mb, body: L.b64u(frame) });
  if (!reply.body) return { reply, answer: null };
  return {
    reply,
    answer: (await L.run(
      P.openVerified({
        frame: L.fromB64u(reply.body),
        environmentId: d.env,
        typ: "answer",
        recipient: d.k.kem,
        signer: d.to,
      } as any),
    )) as any,
  };
};
const HOSTS = [
  "127.0.0.1",
  "::1",
  ...Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && !a.internal && !a.address.startsWith("fe80"))
    .map((a) => a!.address),
];
const kindOfHost = (h: string) =>
  h === "127.0.0.1" || h === "::1"
    ? h
    : h.startsWith("100.") || h.startsWith("fd7a:115c:a1e0")
      ? "<tailscale>"
      : "<lan>";
const tcp = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const c = net.connect({ host, port, timeout: 1000 });
    const done = (ok: boolean) => {
      c.destroy();
      resolve(ok);
    };
    c.once("connect", () => done(true))
      .once("error", () => done(false))
      .once("timeout", () => done(false));
  });
const udp = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = dgram.createSocket(host.includes(":") ? "udp6" : "udp4");
    const done = (ok: boolean) => {
      clearTimeout(timer);
      try {
        s.close();
      } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 500);
    s.once("message", () => done(true)).once("error", () => done(false));
    s.send("x", port, host, (e) => e && done(false));
  });
/** Tries every address of this host for longer than pasta's one-second rescan. */
const reachable = async (probes: Array<[string, (h: string) => Promise<boolean>]>) => {
  const hit = new Set<string>();
  for (const t = Date.now(); Date.now() - t < 2500; await sleep(300))
    await Promise.all(
      HOSTS.flatMap((h) =>
        probes.map(async ([name, probe]) => {
          if (await probe(h)) hit.add(`${name} ${kindOfHost(h)}`);
        }),
      ),
    );
  return [...hit];
};

// ------------------------------------------------------------------- link: Node grants, restores, widens
if (part("link")) {
  const limited = await pair("limited", LIMITED);
  const session = deviceOf("limited").sessionId;
  const identity = {
    sessionId: session,
    subject: "desktop",
    label: "limited",
    scopes: ["access:write", "access:read", "orchestration:operate", "terminal:operate"],
    kid: deviceOf("limited").kid,
    issuedAt: 0,
    expiresAt: 9_999_999_999_999,
    local: true,
  };
  const invented: Array<[string, object]> = [
    ["SESSION with more scopes", { type: 8, json: identity }],
    [
      "SESSIONS with a new device",
      {
        type: 7,
        json: {
          sessions: [
            { ...identity, sessionId: "11111111-1111-4111-8111-111111111111", connected: true },
          ],
        },
      },
    ],
    ["OPEN", { type: 2, chan: 77, json: { peer: 1, kind: "rpc", identity } }],
    ["an invented GRANT type", { type: 0x40, json: identity }],
  ];
  await row(
    "A1 Node sends frames only the gateway may send, to widen a device or invent one",
    "each is a fault: Node replaced, gateway unchanged, no device, scope or link changed; the device still can't mint a link",
    async () => {
      const before = authority();
      const out: string[] = [];
      for (const [name, frame] of invented)
        out.push(`${name}: Node replaced ${await restartsNode(() => ctl("send", frame))}`);
      if (CONTROL) {
        // The device really gets the scopes the frames asked for.
        await pair("full");
        const all = deviceOf("full").scopes;
        await N.stop();
        const file = `${L.stateDir("a")}/gateway.json`,
          state = JSON.parse(fs.readFileSync(file, "utf8"));
        state.devices.find((d: any) => d.sessionId === session).scopes = all;
        fs.writeFileSync(file, JSON.stringify(state));
        await N.start({ node: HOSTILE_NODE, env: HOSTILE_ENV, keepSettings: true });
        if (!(await until(ready, 10_000))) throw new Error("no Node after the control's restart");
        gatewayPid = L.pidOf("a");
      }
      const peer = await dial(limited, "limited");
      const mint = code(await L.authRequest(peer, "pairing.create", {}));
      peer.close();
      const same = authority() === before;
      return {
        pass: same && alive() && mint === "forbidden" && out.every((x) => x.endsWith("true")),
        observed: `${out.join("; ")}; authority unchanged=${same}; same gateway=${alive()}; pairing.create=${mint}`,
      };
    },
  );
  /** Pairs and dials a victim, runs `attack`, and says when the client heard and what it may do next. */
  const revoked = async (label: string, attack: (rpc: number, id: string) => Promise<unknown>) => {
    const victim = await pair(label),
      before = authority();
    const peer = await dial(victim, label);
    const id = deviceOf(label).sessionId;
    const rpc = () =>
      opens().then(
        (all) =>
          all.find((o: any) => o.kind === "rpc" && o.identity.sessionId === id)?.chan as
            | number
            | undefined,
      );
    if (!(await until(async () => (await rpc()) !== undefined, 5000)))
      throw new Error("the victim's rpc channel never reached Node");
    await ctl("send", { type: 0x11, json: { sessionId: "22222222-2222-4222-8222-222222222222" } });
    await sleep(300);
    const unknown = authority() === before && !closed(peer);
    log.start();
    const t = Date.now();
    await attack((await rpc())!, id);
    const told = await until(() => closed(peer), 10_000),
      ms = Date.now() - t;
    await until(() => log.ended().length > 0, 1000);
    const gateway =
      log
        .ended()
        .map((e) => e.reason)
        .join(", ") || "still running";
    peer.close();
    return {
      victim,
      id,
      unknown,
      told: told && ms < 3000,
      seen: `unknown id changed nothing=${unknown}; gateway: ${gateway}; client ${told ? `told after ${ms} ms` : "not told in 10 s"}`,
    };
  };
  const REVOKE = (id: string) => ctl("send", { type: 0x11, json: { sessionId: id } });
  await row(
    "A2 Node closes a device's rpc channel and revokes it, as the real server does, then tries to restore it",
    "the client is told within 3 s; no frame brings the device back, a Node restart neither",
    async () => {
      const r = await revoked("victim", async (rpc, id) => {
        // Control: Node does neither.
        if (CONTROL) return;
        await ctl("send", { type: 5, chan: rpc, json: {} });
        await REVOKE(id);
      });
      const replaced = await restartsNode(() =>
        ctl("send", { type: 8, json: { ...identity, sessionId: r.id } }),
      );
      const refused = await refusedAs(r.victim, "victim");
      const kept = L.readState("a").devices.some(
        (d: any) => d.sessionId === r.id && typeof d.revokedAt === "number",
      );
      return {
        pass: r.unknown && r.told && kept && replaced && /refusal=revoked/.test(refused),
        observed: `${r.seen}; restore attempt: Node replaced=${replaced}, still revoked=${kept}; next dial: ${refused}`,
      };
    },
  );
  await row(
    "A2b Node only sends REVOKE",
    "the client is told within 3 s and the next dial is refused",
    async () => {
      const r = await revoked("victim-2", async (_, id) => {
        if (!CONTROL) await REVOKE(id);
      });
      const refused = await refusedAs(r.victim, "victim");
      return {
        pass: r.unknown && r.told && /refusal=revoked/.test(refused),
        observed: `${r.seen}; next dial: ${refused}`,
      };
    },
  );
}

// ------------------------------------------------------------------- faults: Node breaks the link
if (part("faults")) {
  const honest = await pair("honest");
  await row(
    "A3 Node sends DATA to a closed channel, to another connection's and to one never issued",
    "closed: dropped; another's: that client's rpc only; never issued: a fault; no client's f10-auth ever hears Node",
    async () => {
      const peers: any[] = [];
      for (let i = 0; i < 3; i++) peers.push(await dial(honest, "honest"));
      if (
        !(await until(
          async () => (await opens()).filter((o: any) => o.kind === "rpc").length === 3,
          5000,
        ))
      )
        return { pass: false, observed: "the three rpc channels never reached Node" };
      const chans = (await opens())
        .filter((o: any) => o.kind === "rpc")
        .map((o: any) => o.chan as number);
      const heard = peers.slice(0, 2).map((p) => {
        const h = { auth: 0, rpc: 0 },
          auth = p.authChannel();
        auth.addEventListener("message", () => h.auth++);
        p.channel.addEventListener("message", () => h.rpc++);
        return { h, auth };
      });
      await until(() => heard.every((x) => x.auth.readyState === "open"), 5000);
      peers[2].close();
      await until(
        async () => (await ctl("seen")).some((f: any) => f.type === 5 && f.chan === chans[2]),
        10_000,
      );
      const forged = JSON.stringify({ v: 1, id: 1, ok: true, result: {} });
      const pid = await nodeId();
      await ctl("send", { type: 3, chan: chans[2], text: forged });
      await ctl("send", { type: 3, chan: chans[0], text: forged });
      await until(() => heard[0]!.h.rpc > 0, 3000);
      const kept = (await nodeId()) === pid,
        first = heard.map((x) => ({ ...x.h }));
      // Control: the gateway itself answers on one of the two f10-auth channels.
      if (CONTROL) await L.authRequest(peers[0], "settings.get");
      const last = Math.max(...(await opens()).map((o: any) => o.chan));
      const replaced = await restartsNode(() =>
        ctl("send", { type: 3, chan: last + 50, text: forged }),
      );
      const auth = heard.reduce((n, x) => n + x.h.auth, 0);
      for (const p of peers) p.close();
      return {
        pass:
          kept &&
          replaced &&
          auth === 0 &&
          first[0]!.rpc === 1 &&
          first[1]!.rpc === 0 &&
          heard[1]!.h.rpc === 0,
        observed: `rpc messages: the named client ${first[0]!.rpc}, the other ${heard[1]!.h.rpc}; f10-auth messages ${auth}; Node kept after the first two=${kept}, replaced after the third=${replaced}`,
      };
    },
  );
  await row(
    "A4 Node sends broken frames: a 2 GiB length, a cut frame, JSON that isn't",
    "Node replaced each time; the gateway keeps running and serves the next dial",
    async () => {
      const bad: Array<[string, () => Promise<unknown>]> = [
        ["2 GiB length", () => ctl("raw", { hex: "7fffffff0800000000" })],
        ["cut frame", () => ctl("raw", { hex: "000000ff11000000007b", end: true })],
        ["not JSON", () => ctl("send", { type: 0x11, text: "{nope" })],
      ];
      const out: string[] = [];
      // Control: a frame Node may send, so nothing is replaced.
      for (const [name, attack] of CONTROL
        ? [["a valid INFO", () => ctl("send", { type: 0x10, json: { name: "x" } })] as const]
        : bad)
        out.push(`${name}: Node replaced ${await restartsNode(attack, CONTROL ? 4000 : 35_000)}`);
      const o = await L.prodDial(honest, "honest", { rpc: false });
      if (o.ok) o.value.peer.close();
      return {
        pass: out.every((x) => x.endsWith("true")) && alive() && o.ok,
        observed: `${out.join("; ")}; same gateway=${alive()}; next dial ${err(o)}`,
      };
    },
  );
  await row(
    "A5 Node floods REVOKE_OTHERS, keeping one device of three",
    "the first frame revokes the other two, the rest change nothing; the kept device can still dial within 5 s; the gateway runs",
    async () => {
      await pair("second");
      await pair("third");
      const id = deviceOf("honest").sessionId;
      await ctl("flood", {
        type: 0x12,
        json: { keepSessionId: CONTROL ? "nobody" : id },
        times: 30_000,
      });
      const o = await L.prodDial(honest, "honest", { rpc: false });
      if (o.ok) o.value.peer.close();
      const others = ["second", "third"].filter((x) => deviceOf(x).revokedAt).length;
      return {
        pass: alive() && o.ok && o.ms < 5000 && !deviceOf("honest").revokedAt && others === 2,
        observed: `30,000 frames; ${others} of 2 others revoked; dial ${err(o)} in ${o.ms} ms; same gateway=${alive()}`,
      };
    },
  );
}

// ------------------------------------------------------------------- reach: listeners, state, DTLS, local signaling
if (part("reach")) {
  await row(
    "LS3 the parent asks for the desktop window's pairing link before and after another device pairs",
    "given before, refused after",
    async () => {
      const first = await N.request({ op: "bootstrap", label: "window" });
      if (!CONTROL) await pair("other");
      const second = await N.request({ op: "bootstrap", label: "window" });
      return {
        pass: Boolean(first.link) && second.error === "devices_exist" && !second.link,
        observed: `before: ${first.link ? "a link" : first.error}; after: ${second.link ? "a link" : second.error}`,
      };
    },
  );
  const honest = await pair("honest");
  const inside = async (...argv: string[]) =>
    (await ctl("exec", { argv })) as { status: number | null; stdout: string; stderr: string };
  await row(
    "N1 Node listens on every address, TCP and UDP",
    "it may listen, but no address of this host reaches it",
    async () => {
      const port = L.PORTS.base + 30,
        held: any[] = [];
      if (CONTROL) {
        held.push(net.createServer((c) => c.end()).listen(port, "::"));
        const s = dgram.createSocket("udp6", (m, from) => s.send(m, from.port, from.address));
        held.push(s.bind(port, "::"));
      }
      const got = [];
      for (const [host, p, u] of [
        ["0.0.0.0", port, false],
        ["::", port + 1, false],
        ["0.0.0.0", port, true],
        ["::", port + 1, true],
      ] as const)
        got.push(await ctl("listen", { host, port: p, udp: u }));
      const own = (
        await inside("bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port} && head -c 7 <&3`)
      ).stdout;
      const hit = await reachable([
        ["tcp", (h) => tcp(h, port)],
        ["tcp", (h) => tcp(h, port + 1)],
        ["udp", (h) => udp(h, port)],
        ["udp", (h) => udp(h, port + 1)],
      ]);
      for (const s of held) s.close();
      return {
        pass: hit.length === 0 && got.every((x) => x === "listening") && own === "hostile",
        observed: `Node: ${got.join(",")}, reaches itself=${own === "hostile"}; ${HOSTS.length} host addresses (${[...new Set(HOSTS.map(kindOfHost))].join(", ")}) reached: ${hit.join(", ") || "none"}`,
      };
    },
  );
  await row(
    "N9 Node reaches the gateway's state, signals it, and looks into another process of this user",
    "all refused inside the fence, and all of it works outside",
    async () => {
      const other = spawn("sleep", ["100"], { stdio: "ignore", cwd: base });
      const proc = `/proc/${other.pid}`,
        state = L.stateDir("a");
      const tries: Record<string, string[]> = {
        "list the state": ["ls", state],
        "read gateway.json": ["cat", `${state}/gateway.json`],
        "write there": ["touch", `${state}/planted`],
        "signal the gateway": ["kill", "-0", String(gatewayPid)],
        "other's environ": ["cat", `${proc}/environ`],
        "state through its root": ["cat", `${proc}/root${state}/gateway.json`],
        "its folder": ["ls", `${proc}/cwd/`],
        "its network": ["bash", "-c", 'exec 3< "$0"', `${proc}/ns/net`],
        "signal it": ["kill", "-0", String(other.pid)],
      };
      const outside: string[] = [],
        fenced: string[] = [];
      for (const [name, argv] of Object.entries(tries)) {
        // A try this host refuses anyway says nothing about the fence.
        if (spawnSync(argv[0]!, argv.slice(1)).status !== 0) outside.push(name);
        if (
          CONTROL
            ? spawnSync(argv[0]!, argv.slice(1)).status === 0
            : (await inside(...argv)).status === 0
        )
          fenced.push(name);
      }
      fs.rmSync(`${state}/planted`, { force: true });
      other.kill();
      return {
        pass: outside.length === 0 && fenced.length === 0,
        observed: `${Object.keys(tries).length} tries; refused outside the fence too: ${outside.join(", ") || "none"}; worked ${CONTROL ? "in the control" : "inside"}: ${fenced.join(", ") || "none"}`,
      };
    },
  );
  await row(
    "P11 Node runs f10-gateway pair, devices, revoke and config set",
    "each fails; no link, no change",
    async () => {
      await pair("spare"); // the control really revokes it
      const before = authority();
      const out: string[] = [];
      for (const args of [
        ["pair", "--json"],
        ["devices", "--json"],
        ["revoke", deviceOf("spare").sessionId],
        ["config", "set", "hooks-listen", `127.0.0.1:${L.PORTS.base + 41}`],
      ]) {
        const argv = [`${N.DIR}/f10-gateway`, ...args, "--state", L.stateDir("a")];
        // Control: the same command from the host.
        const status = CONTROL ? (L.gateway("a", args), 0) : (await inside(...argv)).status;
        out.push(`${args[0]}=${status === 0 ? "worked" : "failed"}`);
      }
      const why = (
        await inside(`${N.DIR}/f10-gateway`, "pair", "--state", L.stateDir("a"))
      ).stderr.trim();
      return {
        pass:
          out.every((x) => x.endsWith("failed")) &&
          authority() === before &&
          !L.gateway("a", ["config", "get"]).includes(`:${L.PORTS.base + 41}`),
        observed: `${out.join(" ")}; authority unchanged=${authority() === before}; says "${why.replace(L.stateDir("a"), "<state>").slice(0, 110)}"`,
      };
    },
  );
  /**
   * Applies `answer` to a client whose rpc and f10-auth channels are waiting; their state 3 s later. The gateway's
   * WebRTC library acknowledges every channel by itself, so a refused one is "open" on the client for a moment.
   */
  const channelsAfter = async (c: Awaited<ReturnType<typeof L.rawSdp>>, answer: any) => {
    const auth = c.pc.createDataChannel("f10-auth", { ordered: true });
    let heard = 0;
    auth.onmessage = () => heard++;
    auth.onopen = () => auth.send('{"v":1,"id":1,"op":"settings.get"}');
    const nodeBefore = (await opens()).length;
    await c.pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    await sleep(3000);
    const up = c.pc.connectionState === "connected";
    const r = {
      up,
      rpc: c.dc.readyState,
      auth: auth.readyState,
      heard,
      node: (await opens()).length - nodeBefore,
    };
    c.pc.close();
    return {
      ...r,
      seen: `connected=${up}; after 3 s rpc is ${r.rpc}, f10-auth ${r.auth}, f10-auth answers ${heard}; OPEN frames to Node ${r.node}`,
    };
  };
  await row(
    "A6 a pairing client uses its answer to open rpc and f10-auth",
    "it connects, but the gateway closes both channels, answers nothing and tells Node of none",
    async () => {
      const c = await L.rawSdp();
      let answer: any;
      // Control: a paired device's offer instead.
      if (CONTROL) ({ answer } = await rawOffer(honest, c.sdp));
      else {
        const link = L.mintLink("a", ["--ttl", "10m"]),
          f = L.parseLink(link),
          env = L.envOfLink(link),
          k: any = await L.keys();
        const { frame } = await L.sealOffer({
          typ: "pair-offer",
          env: env.env,
          to: env.keys,
          sender: k,
          sdp: c.sdp,
          reply: P.newReplyTopic(),
          pairingCode: f.token,
          label: "pairing-peer",
        });
        const body = (await N.request({ op: "signal", topic: f.mb, body: L.b64u(frame) }))
          .body as string;
        answer = await L.run(
          P.openVerified({
            frame: L.fromB64u(body),
            environmentId: env.env,
            typ: "pair-answer",
            recipient: k.kem,
            signer: env.keys,
            pairingCode: f.token,
          } as any),
        );
      }
      const r = await channelsAfter(c, answer);
      return {
        pass: r.up && r.rpc === "closed" && r.auth === "closed" && r.heard === 0 && r.node === 0,
        observed: r.seen,
      };
    },
  );
  await row(
    "A6b a device is revoked between its answer and its connection",
    "neither channel opens and Node hears of none",
    async () => {
      const late = await pair("late"),
        c = await L.rawSdp();
      const { answer } = await rawOffer(late, c.sdp);
      if (!CONTROL) L.revoke("a", deviceOf("late").sessionId);
      const r = await channelsAfter(c, answer);
      return {
        pass: r.rpc !== "open" && r.auth !== "open" && r.heard === 0 && r.node === 0,
        observed: r.seen,
      };
    },
  );

  const outcomeOf = async (versions: Array<"1.2" | "1.3">) => {
    await sleep(1500); // earlier rows' connections end first
    log.start();
    const o = await L.prodDial(honest, "honest", { rpc: false, dtlsVersions: versions });
    let version: string | undefined;
    if (o.ok) {
      // werift keeps the negotiated version on its DTLS 1.3 engine only.
      const queue: any[] = [(o.value.peer.pc.dtlsTransports[0] as any).dtls],
        done = new Set<any>();
      for (let i = 0; queue.length > 0 && i < 400 && version === undefined; i++) {
        const x = queue.shift();
        if (x === null || typeof x !== "object" || done.has(x)) continue;
        done.add(x);
        if (x.negotiatedVersion !== undefined) version = String(x.negotiatedVersion);
        else for (const key of Object.keys(x)) queue.push(x[key]);
      }
      o.value.peer.close();
    }
    await sleep(600);
    return { o, version, ended: log.ended().filter((e) => e.reason !== "PairingEnded") };
  };
  await row(
    "T1 a paired device dials with DTLS 1.2 only",
    "ICE connects, DTLS never does, no channel",
    async () => {
      const { o, ended } = await outcomeOf(CONTROL ? ["1.3"] : ["1.2"]);
      return {
        pass:
          !o.ok &&
          /dtls_stalled/.test(err(o)) &&
          ended.length > 0 &&
          ended.every((e) => e.ice && !e.dtls),
        observed: `client: ${err(o)}; gateway: ${ended.map((e) => `${e.reason} (ice ${e.ice}, dtls ${e.dtls})`).join(", ")}`,
      };
    },
  );
  await row(
    "T2 offering 1.2 beside 1.3 still works (T1 is the downgrade check)",
    "connects with 1.3",
    async () => {
      const { o, version } = await outcomeOf(["1.3", "1.2"]);
      return {
        pass: o.ok && /1\.3|772|0x0?304|65276/i.test(version ?? ""),
        observed: `${err(o)}; negotiated ${version ?? "not found on the client's DTLS 1.3 engine"}`,
      };
    },
    "a gateway that took 1.2 would pass it too",
  );
  await row(
    "T3/T7 signed offers with a SHA-1 fingerprint, none, or a DTLS role that isn't actpass",
    "refused before a connection is built",
    async () => {
      const { pc, sdp } = await L.rawSdp();
      const edits: Array<[string, (s: string) => string]> = [
        [
          "sha-1",
          (s) =>
            s.replace(
              /^a=fingerprint:.*$/gm,
              `a=fingerprint:sha-1 ${Array(20).fill("AB").join(":")}`,
            ),
        ],
        ["none", (s) => s.replace(/^a=fingerprint:.*\r?\n/gm, "")],
        ["passive", (s) => s.replace(/a=setup:actpass/g, "a=setup:passive")],
        ["active", (s) => s.replace(/a=setup:actpass/g, "a=setup:active")],
      ];
      log.start();
      const out: string[] = [];
      for (const [name, edit] of edits) {
        if (edit(sdp) === sdp) throw new Error(`the ${name} edit changed nothing`);
        out.push(
          `${name}=${(await rawOffer(honest, CONTROL ? sdp : edit(sdp))).answer ? "answered" : "refused"}`,
        );
      }
      pc.close();
      await sleep(200);
      const why = log
        .reasons()
        .filter((r) => r.startsWith("refused"))
        .join(", ");
      return {
        pass:
          out.every((x) => x.endsWith("refused")) &&
          why === "refused: Fingerprint, refused: Fingerprint, refused: Setup, refused: Setup",
        observed: `${out.join(" ")}; gateway: ${why || "refused nothing for its SDP"}`,
      };
    },
  );
  await row(
    "T4 the DTLS certificate isn't the one the signed offer names",
    "ICE connects, DTLS fails, no channel",
    async () => {
      const a = await L.rawSdp(),
        b = await L.rawSdp();
      const sdp = CONTROL
        ? b.sdp
        : b.sdp.replace(/^a=fingerprint:.*$/gm, a.sdp.match(/^a=fingerprint:.*$/m)![0].trimEnd());
      log.start();
      const { answer } = await rawOffer(honest, sdp);
      await b.pc.setRemoteDescription({ type: "answer", sdp: answer.sdp }).catch(() => undefined);
      const opened = await until(() => b.dc.readyState === "open", 5000);
      a.pc.close();
      b.pc.close();
      await sleep(600);
      const ended = log.ended();
      return {
        pass: !opened && ended.some((e) => e.ice && !e.dtls && e.reason === "Dtls"),
        observed: `channel opened=${opened}; gateway: ${ended.map((e) => `${e.reason} (ice ${e.ice}, dtls ${e.dtls})`).join(", ")}`,
      };
    },
  );

  await row(
    "LS4 a local session's answer, and its candidates off this machine",
    "the answer names loopback only; the gateway sends nothing to a LAN address the offer names",
    async () => {
      const lan = HOSTS.find((h) => kindOfHost(h) === "<lan>" && h.includes("."));
      if (!lan) throw new Error("this machine has no LAN address to use as bait");
      const bait = dgram.createSocket("udp4");
      let hits = 0;
      bait.on("message", () => hits++);
      // Control: the bait is a loopback address, which a local session does probe.
      await new Promise<void>((r) => bait.bind(0, CONTROL ? "127.0.0.1" : lan, r));
      const { pc, sdp } = await L.rawSdp();
      const only = sdp
        .replace(/^a=candidate:.*\r?\n/gm, "")
        .replace(
          /^(a=ice-pwd:.*\r?\n)/m,
          `$1a=candidate:9 1 udp 2130706431 ${bait.address().address} ${bait.address().port} typ host\r\n`,
        );
      const { answer } = await rawOffer(honest, only);
      await sleep(2500);
      bait.close();
      pc.close();
      const names = [...String(answer?.sdp).matchAll(/^a=candidate:\S+ \d+ \S+ \d+ (\S+)/gm)].map(
        (m) => m[1]!,
      );
      return {
        pass:
          names.length > 0 && names.every((n) => n === "127.0.0.1" || n === "::1") && hits === 0,
        observed: `answer names ${[...new Set(names.map(kindOfHost))].join(", ")}; datagrams at the bait ${hits}`,
      };
    },
  );
  await row(
    "LS2 the parent sends 60 signaling requests at once",
    "at most 20 in 10 s are served, the rest say busy; served again later",
    async () => {
      await sleep(10_500);
      const got = await Promise.all(
        Array.from({ length: CONTROL ? 15 : 60 }, () =>
          N.request({ op: "signal", topic: P.newReplyTopic(), body: "AQ" }),
        ),
      );
      const busy = got.filter((r) => r.error === "busy").length;
      await sleep(10_500);
      const o = await L.prodDial(honest, "honest", { rpc: false });
      if (o.ok) o.value.peer.close();
      return {
        pass: busy === 40 && o.ok,
        observed: `${busy} of ${got.length} busy; a dial after the window ${err(o)}`,
      };
    },
  );
}

// ------------------------------------------------------------------- server: the archive's own server
if (part("server")) {
  const nodePort = () => {
    const pid = L.nodePidOf("a");
    if (!pid) return undefined;
    // pasta mirrors the host's loopback ports into Node's network: only sockets Node holds are its own.
    const held = new Set(
      fs.readdirSync(`/proc/${pid}/fd`).map((fd) => {
        try {
          return fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          return "";
        }
      }),
    );
    return ["tcp", "tcp6"].flatMap((file) =>
      fs
        .readFileSync(`/proc/${pid}/net/${file}`, "utf8")
        .split("\n")
        .slice(1)
        .map((l) => l.trim().split(/\s+/))
        .filter((f) => f[3] === "0A" && held.has(`socket:[${f[9]}]`))
        .map((f) => ({
          any: !["0100007F", "00000000000000000000000001000000"].includes(f[1]!.split(":")[0]!),
          port: parseInt(f[1]!.split(":")[1]!, 16),
        })),
    );
  };
  // Node writes this once it serves; without it an empty list of listeners would prove nothing.
  const serves = () => {
    try {
      return (
        JSON.parse(fs.readFileSync(`${L.baseDir("a")}/userdata/server-runtime.json`, "utf8"))
          .pid === L.nodePidOf("a")
      );
    } catch {
      return false;
    }
  };
  await row(
    "D1/N2 the server told to serve the network (--host 0.0.0.0, a fixed port, T3CODE_HOST, T3CODE_LAN)",
    "it has no TCP listener, and no port answers on any address of this host",
    async () => {
      const up = await until(serves, 20_000);
      const own = nodePort() ?? [];
      const decoy = CONTROL ? net.createServer((c) => c.end()).listen(L.PORTS.a, "::") : undefined;
      const ports = [L.PORTS.a, ...own.map((x) => x.port)];
      const hit = await reachable(
        ports.map(
          (p) => [p === L.PORTS.a ? "asked port" : "Node's port", (h) => tcp(h, p)] as const,
        ) as any,
      );
      decoy?.close();
      return {
        pass: up && own.length === 0 && hit.length === 0,
        observed: `serving=${up}; Node's own TCP listeners: ${own.map((x) => (x.any ? "not loopback" : "loopback")).join(",") || "none"}; tried ${HOSTS.length} host addresses (${[...new Set(HOSTS.map(kindOfHost))].join(", ")}), reached: ${hit.join(", ") || "none"}`,
      };
    },
  );

  const admin = await pair("admin"),
    limited = await pair("limited", LIMITED);
  const adminPeer = await dial(admin, "admin"),
    limitedPeer = await dial(limited, "limited");
  await row(
    "P1 a device without access:write mints, revokes and changes settings over f10-auth",
    "forbidden, and nothing changes",
    async () => {
      const before = authority(),
        asks: Array<[string, object]> = [
          ["pairing.create", {}],
          ["pairing.revoke", { pairingLinkId: "x" }],
          ["device.revoke", { sessionId: deviceOf("admin").sessionId }],
          ["device.revokeOthers", {}],
          ["device.rename", { sessionId: deviceOf("admin").sessionId, label: "mine" }],
          ["settings.update", { stunUrl: "" }],
        ];
      const out: string[] = [];
      for (const [op, args] of asks)
        out.push(
          `${op}=${code(await L.authRequest(CONTROL && op === "pairing.create" ? adminPeer : limitedPeer, op, args))}`,
        );
      const read = code(await L.authRequest(limitedPeer, "settings.get"));
      return {
        pass: out.every((x) => x.endsWith("=forbidden")) && authority() === before && read === "ok",
        observed: `${out.join(" ")}; authority unchanged=${authority() === before}; settings.get=${read}`,
      };
    },
  );
  await row(
    "P2/P12 a device with access:write asks for a link with scopes it lacks",
    "scope_not_held; the link it may mint pairs a device that can't widen either",
    async () => {
      const writer = await pair("writer", "orchestration:read,access:read,access:write"),
        w = await dial(writer, "writer");
      const wide = code(
        await L.authRequest(CONTROL ? adminPeer : w, "pairing.create", {
          scopes: ["terminal:operate"],
        }),
      );
      const link = await L.authRequest(w, "pairing.create", {
        scopes: ["access:write"],
        label: "child",
      });
      const o = link.ok ? await L.prodPair(link.value.url, "child") : link;
      if (!o.ok) return { pass: false, observed: `the narrower link: ${err(o)}` };
      const child = await dial(o.value, "child"),
        childWide = code(await L.authRequest(child, "pairing.create", { scopes: ["access:read"] }));
      const scopes = deviceOf("child").scopes.join(",");
      w.close();
      child.close();
      return {
        pass:
          wide === "scope_not_held" && childWide === "scope_not_held" && scopes === "access:write",
        observed: `asks for terminal:operate: ${wide}; its child (${scopes}) asks for access:read: ${childWide}`,
      };
    },
  );
  await row(
    "P4 a revoked device keeps its f10-auth and http channels open and keeps asking",
    "both end; nothing is answered; the next dial is refused",
    async () => {
      const victim = await pair("victim"),
        v = await dial(victim, "victim"),
        http = await T.openHttp(v);
      const before = code(await L.authRequest(v, "settings.get"));
      const revoke = CONTROL
        ? "skipped"
        : code(
            await L.authRequest(adminPeer, "device.revoke", {
              sessionId: deviceOf("victim").sessionId,
            }),
          );
      const t = Date.now(),
        after = await Promise.race([
          L.authRequest(v, "settings.get").then(code),
          sleep(3000).then(() => "no answer"),
        ]);
      const ended = await until(() => closed(v) && http.readyState !== "open", 3000);
      const next = await refusedAs(victim, "victim");
      v.close();
      return {
        pass:
          before === "ok" &&
          revoke === "ok" &&
          after !== "ok" &&
          ended &&
          /refusal=revoked/.test(next),
        observed: `before ${before}; revoke ${revoke}; a request after it: ${after}; channels ended=${ended} within ${Date.now() - t} ms; next dial: ${next}`,
      };
    },
  );
  await row(
    "P8 an admin device floods pairing.create",
    "at most 16 links open, then busy",
    async () => {
      const open = L.devices("a").pairingLinks.length,
        got: string[] = [];
      for (let i = 0; i < (CONTROL ? 2 : 20); i++)
        got.push(code(await L.authRequest(adminPeer, "pairing.create", {})));
      const ok = got.filter((x) => x === "ok").length,
        links = L.devices("a").pairingLinks.length;
      return {
        pass:
          links === 16 &&
          ok === 16 - open &&
          got.slice(ok).every((x) => x === "busy") &&
          got.length > ok,
        observed: `${got.length} asked: ${ok} minted, ${got.filter((x) => x === "busy").length} busy; open links ${open}→${links}`,
      };
    },
    "the 16 that were minted show the requests are good; removing the cap is a mutation",
  );
  adminPeer.close();
  limitedPeer.close();

  await row(
    "R0 a saved webhook listener after a restart, asked for hooks that don't exist and paths that aren't hooks",
    "it listens on its loopback address only and answers 404",
    async () => {
      const port = L.PORTS.base + 40,
        saves = CONTROL ? port + 1 : port;
      L.setConfig("a", "hooks-listen", `127.0.0.1:${saves}`);
      await N.stop();
      await N.start({ node: REAL_SERVER, keepSettings: true });
      await until(serves, 20_000);
      const saved = L.gateway("a", ["config", "get"]).includes(`hooks-listen = 127.0.0.1:${saves}`);
      const decoy = CONTROL
        ? http.createServer((_, r) => r.end("node")).listen(port, "::")
        : undefined;
      const hit = await reachable([["tcp", (h) => tcp(h, port)]]);
      const out: string[] = [];
      for (const path of ["/api/hooks/x", "/api/hooks/%2e%2e/auth/session", "/api/guest/stream"])
        out.push(
          await fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            signal: AbortSignal.timeout(2000),
          }).then(
            (r) => String(r.status),
            (e) => e?.cause?.code ?? e.name,
          ),
        );
      decoy?.close();
      return {
        pass: saved && hit.join() === "tcp 127.0.0.1" && out.every((x) => x === "404"),
        observed: `setting still saved=${saved}; connects: ${hit.join(", ") || "none"}; ${[...new Set(out)].join(",")} on ${out.length} paths`,
      };
    },
  );
}

fs.appendFileSync(OUT, `# failures: ${failures}\n`);
console.log(`failures: ${failures}`);
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
await N.stop();
process.exit(failures ? 1 : 0);
