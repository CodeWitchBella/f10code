// STUN and candidate attacks A1–F2 against gateway A (Node behind it), through the hostile ntfy proxy, with
// the production dialer on werift. Local STUN servers only (never stun.f10code.app).
import fs from "node:fs";
import * as L from "../common/lib.ts";
import * as X from "./lib.ts";
import { lines as unitLines } from "./unit.ts";
const { P, sleep } = L;

const OUT = `${L.H}/results-stun.txt`;
const DETAIL = `${L.H}/results-stun-detail.log`;
fs.writeFileSync(
  OUT,
  `# STUN suite — ${new Date().toISOString()}\n# STUN host ${X.STUN_HOST}\n# name | expected | observed | verdict\n`,
);
fs.writeFileSync(DETAIL, "");
const detail = (...a: unknown[]) =>
  fs.appendFileSync(
    DETAIL,
    a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n",
  );
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined;
const logA = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
let failures = 0;
type R = { pass: boolean | "notrun"; observed: string };
const err = (o: L.Outcome) => (o.ok ? "succeeded" : L.describeError(o.error));
async function row(name: string, expected: string, fn: () => Promise<R>) {
  if (ONLY && !ONLY.test(name)) return;
  L.proxy.hook = undefined;
  logA.start();
  let r: R;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, observed: `harness error: ${L.describeError(e)}` };
    detail(name, String((e as any)?.stack ?? e));
  }
  L.proxy.hook = undefined;
  const reasons = logA.reasons();
  const verdict = r.pass === "notrun" ? "NOT RUN" : r.pass ? "PASS" : "FAIL";
  if (verdict === "FAIL") failures++;
  const line = `${name} | ${expected} | ${r.observed}${reasons.length ? ` [env: ${[...new Set(reasons)].join(", ")}]` : ""} | ${verdict}`;
  fs.appendFileSync(OUT, line + "\n");
  console.log(line);
}
for (const l of unitLines) {
  fs.appendFileSync(OUT, l + "\n");
  if (/\| FAIL$/.test(l)) failures++;
}

// ------------------------------------------------------------------- world
const S1 = X.stunUrl(10),
  S2 = X.stunUrl(11),
  FAKE = X.stunUrl(12),
  SILENT = X.stunUrl(13),
  GARBAGE = X.stunUrl(14);
const SINK_PORT = X.port(15);
const stun1 = X.stunServer("honest", 10, "honest");
const stun2 = X.stunServer("honest2", 11, "honest");
const stunFake = X.stunServer("fake", 12, `fake=${X.STUN_HOST}:${SINK_PORT}`);
const stunSilent = X.stunServer("silent", 13, "silent");
const stunGarbage = X.stunServer("garbage", 14, "garbage");
const fakeSink = X.sinks("fake", [`${X.STUN_HOST}:${SINK_PORT}`]);
const packPorts = Array.from({ length: 20 }, (_, i) => X.port(30 + i));
const packSinks = X.sinks(
  "pack",
  packPorts.map((p) => `${X.STUN_HOST}:${p}`),
);
const b6 = { lo: X.port(50), tcp: X.port(51), c2: X.port(52) };
const b6Sinks = X.sinks("b6", [
  `127.0.0.1:${b6.lo}`,
  `${X.STUN_HOST}:${b6.tcp}`,
  `${X.STUN_HOST}:${b6.c2}`,
]);
const allStun = [stun1, stun2, stunFake, stunSilent, stunGarbage];
const proxyServer = await L.startProxy();
await X.setStun("a", S1);
const links: string[] = [];
const take = async () => {
  const link = L.mintLink("a", ["--ttl", "45m"]);
  links.push(link);
  if (!(await L.subscribed("a"))) throw new Error("gateway a did not subscribe to its new link");
  return link;
};

// ------------------------------------------------------------------- A
let D1!: L.Pairing;
await row("A1 honest pair: pair-answer's stun saved in pins", `pins.stun = ${S1}`, async () => {
  const o = await L.prodPair(await take(), "dev-1");
  if (o.ok) D1 = o.value;
  return {
    pass: o.ok && o.value.pins.stun === S1,
    observed: o.ok
      ? `paired in ${o.ms} ms; pins.stun=${o.value.pins.stun}; pairing peer config=${JSON.stringify(L.peerConfigs.at(-1))}`
      : err(o),
  };
});
if (!D1) {
  console.log("pairing failed");
  process.exit(2);
}
const pairDev = async (actor: string, link: string): Promise<X.Dev> => {
  const o = await L.prodPair(link, actor);
  if (!o.ok) throw new Error(`pair ${actor}: ${err(o)}`);
  return { env: o.value.environmentId, pairing: o.value, actor };
};
const R2 = await pairDev("dev-r2", await take()),
  R3 = await pairDev("dev-r3", await take()),
  R4 = await pairDev("dev-r4", await take()),
  R5 = await pairDev("dev-r5", await take());
const D6 = (await pairDev("dev-6", await take())).pairing;
let rr = 0;
const rawDevs = [R2, R3, R4, R5];
const nextRaw = () => rawDevs[rr++ % rawDevs.length]!;

let olderAnswerForD1: string | undefined;
await row(
  "A2 honest dial: client peer built with the STUN; both sides query it",
  "peer config {stun}; ≥ 2 STUN sources; connected",
  async () => {
    stun1.start();
    const pc0 = L.peerConfigs.length;
    const since = L.proxy.publishes.length;
    const o = await L.prodDial(D1, "dev-1");
    await sleep(300);
    const src = X.stunSources(stun1);
    olderAnswerForD1 = L.proxy.publishes
      .slice(since)
      .filter((e) => e.actor === "env-a" && e.kind === "sealed")
      .at(-1)?.body;
    return {
      pass: o.ok && L.peerConfigs.slice(pc0).every((c) => c.stun === S1) && src.size >= 2,
      observed: `${o.ok ? `connected in ${o.ms} ms` : err(o)}; configs=${JSON.stringify(L.peerConfigs.slice(pc0))}; STUN requests from ${src.size} sockets`,
    };
  },
);

// ------------------------------------------------------------------- B
const pids = () => `${L.pidOf("a")}/${L.nodePidOf("a")}`;
/** The gateway catches a peer task's panic and logs it, so an unchanged PID alone proves too little. */
const panicked = () => /panicked at|Panic/.test(logA.fresh());
const answers: Array<{ sdp: string; stun?: string; latency?: number }> = [];
await row(
  "B1 caps on every env answer",
  "UDP, component 1, no loopback/link-local; fits the byte budget",
  async () => {
    for (let i = 0; i < 3; i++) {
      const r = await X.rawDeviceOffer(nextRaw());
      if (r.answer?.sdp)
        answers.push({ sdp: r.answer.sdp, stun: r.answer.stun, latency: r.latency });
    }
    const all = [...answers.map((a) => a.sdp), ...L.answerSdps];
    const cands = all.flatMap(X.candidatesOf);
    const bad = cands.filter(
      (c) =>
        c.proto !== "udp" ||
        c.comp !== "1" ||
        /^(127\.|169\.254\.|fe80:|::1$)/i.test(c.addr) ||
        /generation|ufrag|network-id|network-cost/.test(c.line),
    );
    const types = cands.reduce((m: any, c) => ((m[c.typ] = (m[c.typ] ?? 0) + 1), m), {});
    const perAnswer = all.map((s) => X.candidatesOf(s).length);
    return {
      pass: all.length >= 3 && bad.length === 0,
      observed: `${all.length} answers; candidates per answer ${Math.min(...perAnswer)}–${Math.max(...perAnswer)}; types ${JSON.stringify(types)}; disallowed=${bad.length}${bad.length ? " " + JSON.stringify(bad.slice(0, 3).map((b) => b.line)) : ""}; answer stun=${answers[0]?.stun}`,
    };
  },
);
await row(
  "B4 paired device packs ~20 candidates aimed at UDP sinks",
  `gateway and Node survive; distinct sinks probed ≤ ${12}`,
  async () => {
    const pid0 = pids();
    packSinks.start();
    if (L.CONTROL)
      await X.rawDeviceOffer(nextRaw(), {
        extraCandidates: packPorts
          .slice(12)
          .map(
            (p, i) => `a=candidate:${900 + i} 1 udp ${2122260223 - i} ${X.STUN_HOST} ${p} typ host`,
          ),
      }); // a second offer reaches the other sinks
    const extra = packPorts.map(
      (p, i) => `a=candidate:${900 + i} 1 udp ${2122260223 - i} ${X.STUN_HOST} ${p} typ host`,
    );
    const r = await X.rawDeviceOffer(nextRaw(), { extraCandidates: extra });
    // The checks are paced, so an uncapped gateway needs more than 5 s to pass 12.
    const hit = new Set<string>();
    for (const t = Date.now(); Date.now() - t < 14_000 && hit.size <= 12; await sleep(250))
      for (const l of packSinks.fresh()) if (/ STUN /.test(l)) hit.add(l.split(" ")[1]!);
    const pid1 = pids();
    return {
      pass: !!r.answer?.sdp && hit.size <= 12 && hit.size > 0 && pid0 === pid1 && !panicked(),
      observed: `offer ${r.bodyBytes} B (ntfy ${r.status}), answered=${!!r.answer?.sdp}; sinks probed ${hit.size}/20; gateway/Node PIDs ${pid0}→${pid1}`,
    };
  },
);
await row("B5 raw sealed offer > 4,079 B", "refused by ntfy or env; no answer", async () => {
  // sealMessage refuses an SDP over the schema's 4,079 chars, so the SDP is padded to just under it:
  // the sealed, base64url body is then well over ntfy's 4 KiB.
  const extra: string[] = [];
  for (let i = 0; extra.join("\r\n").length < 2900; i++)
    extra.push(
      `a=candidate:${700 + i} 1 udp ${2122260223 - i} 198.51.100.${(i % 250) + 1} ${40000 + i} typ host`,
    );
  const r = await X.rawDeviceOffer(nextRaw(), { extraCandidates: extra, wait: 4000 });
  return {
    pass: r.bodyBytes > 4079 && !r.answer,
    observed: `${extra.length} candidates, SDP ${r.payload.sdp.length} chars; publish ${r.bodyBytes} B → ntfy ${r.status}; answer=${r.answer ? "yes" : "none"}`,
  };
});
await row(
  "B5b the same oversized offer from a hostile ntfy, which keeps to no limit",
  "the gateway drops it; no answer",
  async () => {
    const extra: string[] = [];
    for (let i = 0; extra.join("\r\n").length < 2900; i++)
      extra.push(
        `a=candidate:${700 + i} 1 udp ${2122260223 - i} 198.51.100.${(i % 250) + 1} ${40000 + i} typ host`,
      );
    const r = await X.rawDeviceOffer(nextRaw(), {
      extraCandidates: extra,
      wait: 4000,
      inject: true,
    });
    return {
      pass: r.status === 0 && r.bodyBytes > 4079 && !r.answer,
      observed: `${r.bodyBytes} B injected into the gateway's stream=${r.status === 0}; answer=${r.answer ? "yes" : "none"}`,
    };
  },
);
await row(
  "B6 loopback, TCP and component-2 candidates aimed at sinks",
  "env sends nothing to them",
  async () => {
    b6Sinks.start();
    const extra = [
      `a=candidate:801 1 udp 2122260223 127.0.0.1 ${b6.lo} typ host`,
      `a=candidate:802 1 tcp 1518280447 ${X.STUN_HOST} ${b6.tcp} typ host tcptype passive`,
      `a=candidate:803 2 udp 2122260222 ${X.STUN_HOST} ${b6.c2} typ host`,
    ];
    const r = await X.rawDeviceOffer(nextRaw(), { extraCandidates: extra, stripOwn: true });
    await sleep(5000);
    const pk = b6Sinks.fresh().filter((l) => /^\d/.test(l));
    return {
      pass: pk.length === 0 && !!r.answer?.sdp,
      observed: `answered=${!!r.answer?.sdp}; packets to loopback/TCP/comp-2 sinks: ${pk.length}`,
    };
  },
);

// ------------------------------------------------------------------- C
const EVIL = "stun:203.0.113.66:3478";
await row(
  "C1 hostile ntfy injects answers with stun:evil (own-key signed, garbled genuine, plaintext)",
  "all rejected; no peer built with evil STUN; 1 offer only",
  async () => {
    const attacker = await L.keys();
    const pc0 = L.peerConfigs.length,
      since = L.proxy.publishes.length;
    let injected = 0;
    const fakeSdp = (await L.rawSdp()).sdp;
    // Environment A's kid: with the attacker's kid the client's kid check refused
    // the forgery before its signature check was reached. A spoofed sender.kid gets it past
    // sealMessage's own consistency check (as sealOffer does).
    const envKid = await L.run(P.keyId(D1.pins.keys.sig));
    L.proxy.hook = async (e) => {
      if (e.actor === "dev-1" && e.kind === "sealed") {
        const forged = await L.run(
          P.sealMessage({
            payload: {
              v: 1,
              typ: "answer",
              env: D1.environmentId,
              kid: envKid,
              iat: Date.now(),
              nonce: P.randomId(),
              re: P.randomId(),
              srv: { op: 1, sv: "x" },
              sdp: fakeSdp,
              stun: EVIL,
            },
            sender: { ...attacker, kid: envKid },
            recipient: D1.keys.publicKeys,
          } as any),
        );
        const plain = L.b64u(
          new TextEncoder().encode(
            JSON.stringify({
              v: 1,
              typ: "answer",
              env: D1.environmentId,
              sdp: fakeSdp,
              stun: EVIL,
            }),
          ),
        );
        for (const s of L.streamsFor((s) => s.actor === "dev-1"))
          for (const t of s.topics) injected += L.inject(t, L.b64u(forged)) + L.inject(t, plain);
      }
      if (e.actor === "env-a" && e.kind === "sealed") {
        const b = L.fromB64u(e.body);
        b[Math.min(b.length - 1, 150)] ^= 1;
        injected += L.inject(e.topic, L.b64u(b));
      }
      return e.body;
    };
    const o = await L.prodDial(D1, "dev-1");
    L.proxy.hook = undefined;
    const cfgs = L.peerConfigs.slice(pc0);
    const offers = L.proxy.publishes
      .slice(since)
      .filter((e) => e.actor === "dev-1" && e.kind === "sealed").length;
    return {
      pass: o.ok && injected >= 3 && !cfgs.some((c) => c.stun === EVIL) && offers === 1,
      observed: `${o.ok ? "connected" : err(o)}; injected ${injected}; offers ${offers}; configs ${JSON.stringify(cfgs)}`,
    };
  },
);
await row(
  "C3 stale pins.stun → close and re-dial once with the env's STUN",
  "2 offers; last peer uses env's STUN; saveStun once",
  async () => {
    await X.setStun("a", S2);
    stun1.start();
    stun2.start();
    const pc0 = L.peerConfigs.length,
      ss0 = L.stunSaves.length,
      since = L.proxy.publishes.length;
    const o = await L.prodDial(D1, "dev-1");
    const offers = L.proxy.publishes
      .slice(since)
      .filter((e) => e.actor === "dev-1" && e.kind === "sealed").length;
    const cfgs = L.peerConfigs.slice(pc0);
    const saves = L.stunSaves.slice(ss0);
    return {
      pass:
        o.ok &&
        offers === 2 &&
        cfgs.at(-1)?.stun === S2 &&
        cfgs[0]?.stun === S1 &&
        saves.length === 1 &&
        saves[0] === S2 &&
        D1.pins.stun === S2,
      observed: `${o.ok ? "connected" : err(o)}; offers ${offers}; configs ${JSON.stringify(cfgs)}; saveStun ${JSON.stringify(saves)}; STUN1 srcs ${X.stunSources(stun1).size}, STUN2 srcs ${X.stunSources(stun2).size}`,
    };
  },
);
await row("C3' next dial uses the updated pin", "1 offer; no request to the old STUN", async () => {
  stun1.start();
  const since = L.proxy.publishes.length,
    pc0 = L.peerConfigs.length;
  const o = await L.prodDial(D1, "dev-1");
  const offers = L.proxy.publishes
    .slice(since)
    .filter((e) => e.actor === "dev-1" && e.kind === "sealed").length;
  // The gateway no longer uses S1 either; any S1 request would come from the client.
  return {
    pass: o.ok && offers === 1 && X.stunSources(stun1).size === 0,
    observed: `${o.ok ? "connected" : err(o)}; offers ${offers}; configs ${JSON.stringify(L.peerConfigs.slice(pc0))}; old-STUN requests ${X.stunSources(stun1).size}`,
  };
});
await row(
  "C2 replay of an older genuine answer (from S1 days) after the env changed its STUN",
  "rejected (re); old STUN not adopted",
  async () => {
    if (!olderAnswerForD1) return { pass: false, observed: "no captured answer" };
    const pc0 = L.peerConfigs.length,
      ss0 = L.stunSaves.length;
    L.proxy.hook = (e) => {
      if (e.actor === "env-a" && e.kind === "sealed") {
        L.inject(e.topic, olderAnswerForD1!);
        return null;
      }
      return e.body;
    };
    L.D.forgetDials(D1.environmentId, D1.pins.mailbox); // as after an app restart: a late answer to a dial it remembers is only ignored
    const o = await L.prodDial(D1, "dev-1");
    L.proxy.hook = undefined;
    const cfgs = L.peerConfigs.slice(pc0);
    return {
      pass:
        !o.ok &&
        /unverified_answers/.test(err(o)) &&
        !cfgs.some((c) => c.stun === S1) &&
        L.stunSaves.length === ss0,
      observed: `${err(o)}; configs ${JSON.stringify(cfgs)}; saveStun calls ${L.stunSaves.length - ss0}`,
    };
  },
);
await row(
  'C4 env stunUrl "" → answers without stun → client re-dials with none',
  "last peer has no ICE servers; next dial 0 STUN requests",
  async () => {
    await X.setStun("a", L.CONTROL ? S1 : "");
    const pc0 = L.peerConfigs.length,
      ss0 = L.stunSaves.length;
    const o = await L.prodDial(D1, "dev-1");
    const cfgs = L.peerConfigs.slice(pc0);
    for (const s of allStun) s.start();
    const pc1 = L.peerConfigs.length;
    const o2 = await L.prodDial(D1, "dev-1");
    await sleep(300);
    const reqs = allStun.reduce((n, s) => n + X.stunSources(s).size, 0);
    return {
      pass:
        o.ok &&
        o2.ok &&
        cfgs.at(-1)?.stun === undefined &&
        L.peerConfigs.slice(pc1).every((c) => c.stun === undefined) &&
        reqs === 0,
      observed: `dial ${o.ok ? "ok" : err(o)} configs ${JSON.stringify(cfgs)} saveStun ${JSON.stringify(L.stunSaves.slice(ss0))}; next dial ${o2.ok ? "ok" : err(o2)} configs ${JSON.stringify(L.peerConfigs.slice(pc1))}; STUN requests ${reqs}`,
    };
  },
);

// ------------------------------------------------------------------- D
await row(
  "D1 hostile STUN returns a fake srflx (an attacker UDP sink)",
  "fake srflx in the answer (availability only); sink gets STUN, never DTLS; dial verified",
  async () => {
    await X.setStun("a", FAKE);
    fakeSink.start();
    const a0 = L.answerSdps.length;
    const o = await L.prodDial(D1, "dev-1");
    await sleep(3000);
    const pk = fakeSink.fresh().filter((l) => /^\d/.test(l));
    const kinds = pk.reduce(
      (m: any, l) => ((m[l.split(" ")[3]!] = (m[l.split(" ")[3]!] ?? 0) + 1), m),
      {},
    );
    const fakeInAnswer = L.answerSdps
      .slice(a0)
      .some((s) => X.candidatesOf(s).some((c) => c.typ === "srflx" && c.port === SINK_PORT));
    return {
      pass: o.ok && !kinds.DTLS && fakeInAnswer,
      observed: `${o.ok ? "connected" : err(o)}; fake srflx in answer=${fakeInAnswer}; sink packets ${JSON.stringify(kinds)}`,
    };
  },
);
await row(
  "D2 silent STUN",
  "env answer ≤ baseline + 2 s (the gateway gathers for at most 1.5 s); no srflx; dial ok",
  async () => {
    await X.setStun("a", S1);
    const base: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await X.rawDeviceOffer(nextRaw());
      if (r.latency !== undefined) base.push(r.latency);
    }
    await X.setStun("a", SILENT);
    const lat: number[] = [];
    let srflx = 0;
    for (let i = 0; i < 3; i++) {
      const r = await X.rawDeviceOffer(nextRaw());
      if (r.latency !== undefined) lat.push(r.latency);
      if (r.answer?.sdp)
        srflx += X.candidatesOf(r.answer.sdp).filter((c) => c.typ === "srflx").length;
    }
    const o = await L.prodDial(D6, "dev-6");
    const b = Math.max(...base),
      m = Math.max(...lat);
    return {
      pass: lat.length === 3 && m <= Math.min(...base) + 2000 && srflx === 0 && o.ok,
      observed: `baseline ${base.join("/")} ms; silent ${lat.join("/")} ms (Δmax ${m - Math.min(...base)} ms); srflx ${srflx}; dial ${o.ok ? `ok ${o.ms} ms` : err(o)}; (baseline max ${b})`,
    };
  },
);
await row(
  "D3 garbage, wrong-txid and wrong-source STUN replies",
  "none becomes a candidate; gateway and Node PIDs unchanged, no panic; dial ok",
  async () => {
    const pid0 = pids();
    await X.setStun("a", L.CONTROL ? S1 : GARBAGE);
    stunGarbage.start();
    const rs = [];
    for (let i = 0; i < 2; i++) rs.push(await X.rawDeviceOffer(nextRaw()));
    const o = await L.prodDial(D6, "dev-6");
    const pid1 = pids();
    const forged = rs.filter((r) => /6\.6\.6\.6/.test(r.answer?.sdp ?? "")).length;
    return {
      pass:
        pid0 === pid1 &&
        !panicked() &&
        o.ok &&
        X.stunSources(stunGarbage).size > 0 &&
        rs.every((r) => r.answer?.sdp) &&
        forged === 0,
      observed: `answers with the forged address ${forged}/${rs.length}; garbage STUN got ${X.stunSources(stunGarbage).size} sources; answers latency ${rs.map((r) => r.latency).join("/")} ms; dial ${o.ok ? "ok" : err(o)}; gateway/Node PIDs ${pid0}→${pid1}`,
    };
  },
);

// ------------------------------------------------------------------- E2
await row(
  "E2 hostile stun-url through `f10-gateway config set`",
  "every one refused, saved value and answers unchanged; a good one is taken (control)",
  async () => {
    await X.setStun("a", S1);
    const host = X.STUN_HOST,
      p = X.port(10);
    const hostile = [
      `stun:${host}\r\n:${p}`,
      `turn:${host}:${p}`,
      `stuns:${host}:${p}`,
      `stun:${host}:${p}?transport=udp`,
      `stun:u@${host}:${p}`,
      `stun:${host}:0`,
      "stun:127.0.0.1:3478",
      "stun:localhost",
      "stun:[::1]:3478",
      "stun:[fe80::1%25eth0]:3478",
      "http://stun.example",
      ...(L.CONTROL ? [S2] : []),
    ];
    const taken = hostile.filter((v) => {
      try {
        L.setConfig("a", "stun-url", v);
        return true;
      } catch {
        return false;
      }
    });
    const kept = X.savedStun("a") === S1;
    const r = await X.rawDeviceOffer(nextRaw());
    await X.setStun("a", S2);
    const control = X.savedStun("a") === S2;
    await X.setStun("a", S1);
    return {
      pass: taken.length === 0 && kept && r.answer?.stun === S1 && control,
      observed: `${hostile.length} hostile, taken ${JSON.stringify(taken)}; saved value unchanged=${kept}; answer's stun unchanged=${r.answer?.stun === S1}; good value taken=${control}`,
    };
  },
);

// ------------------------------------------------------------------- F
await row(
  "F1 STUN URL in ntfy-visible data (bodies raw/decoded, topics, pairing links)",
  "0",
  async () => {
    // Ports with their colon: five bare digits turn up in random base64 now and then.
    const ports = [10, 11, 12, 13, 14].map((n) => X.port(n));
    const needles = [X.STUN_HOST, ...ports.map((p) => `:${p}`), "stun:"];
    const hay: Array<[string, string]> = [
      ...L.proxy.publishes.flatMap((e): Array<[string, string]> => [
        [`${e.kind} body`, e.body],
        [`${e.kind} body, decoded`, Buffer.from(e.body, "base64url").toString("latin1")],
        ["topic", e.topic],
      ]),
      ...[...L.proxy.streams].flatMap((s) =>
        s.topics.map((t: string): [string, string] => ["topic", t]),
      ),
      ...links.map((l): [string, string] => ["link", l]),
    ];
    const where = (list: string[]) =>
      list.flatMap((n) => hay.filter(([, h]) => h.includes(n)).map(([w]) => `${n} in ${w}`));
    const hits = where(needles),
      chance = where(ports.map(String));
    return {
      pass: hits.length === 0,
      observed: `${L.proxy.publishes.length} publishes + ${links.length} links scanned; hits ${hits.length}${hits.length ? " " + JSON.stringify([...new Set(hits)]) : ""}; the bare digits ${JSON.stringify(chance)}`,
    };
  },
);
await row("F2 where server debug logs mention STUN", "recorded for review", async () => {
  const log = fs.readFileSync(`${L.H}/servers/server-a.log`, "utf8").split("\n");
  const m = log.filter((l) => /stun/i.test(l));
  const kinds = [
    ...new Set(
      m.map((l) =>
        l
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "")
          .replace(/stun:[^\s'",}]+/g, "stun:<url>")
          .replace(/\d+/g, "N")
          .trim()
          .slice(0, 140),
      ),
    ),
  ];
  detail("F2 lines", m.slice(0, 50));
  return {
    pass: true,
    observed: `${m.length} lines mention stun; distinct shapes ${kinds.length}: ${kinds.slice(0, 6).join(" ‖ ")}`,
  };
});

fs.appendFileSync(OUT, `# failures: ${failures}\n`);
console.log(`failures: ${failures}`);
for (const p of [...allStun, fakeSink, packSinks, b6Sinks]) p.stop();
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxyServer.close();
proxyServer.closeAllConnections?.();
process.exit(failures ? 1 : 0);
