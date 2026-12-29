// Runs honest pairing + reconnect + RPC, then every attack, against two real gateways (A, B) with
// their Node servers and a real ntfy behind the hostile proxy. One line per attack in results.txt.
// PART picks one of four independent parts (run.sh runs them side by side, each with its own world);
// the honest rows, the log scan and the final reconnect run in every part.
import fs from "node:fs";
import { spawn } from "node:child_process";
import * as L from "../common/lib.ts";
import * as T from "../http/lib.ts";
const { P, D, sleep } = L;

const OUT = `${L.H}/results.txt`;
const DETAIL = `${L.H}/results-detail.log`;
fs.writeFileSync(
  OUT,
  `# Signaling suite — ${new Date().toISOString()}\n# ntfy: common/server.yml.tmpl${process.env.EXEMPT_ENV === "1" ? " + env IPs exempt from request limits" : " + environment users on the f10-environment tier (no exemption)"}\n# name | expected | observed | verdict\n`,
);
fs.writeFileSync(DETAIL, "");
const detail = (...a: unknown[]) =>
  fs.appendFileSync(
    DETAIL,
    a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n",
  );
const logA = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const logB = new L.ServerLog("b", `${L.H}/servers/server-b.log`);
const PART = process.env.PART ?? "all";
const part = (name: string) => PART === "all" || PART === name;
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined;
let failures = 0;
const measurements: string[] = [];

type R = { pass: boolean; observed: string; reason?: string | RegExp };
const counts = (xs: string[]) => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(", ");
};
async function attack(name: string, expected: string, fn: () => Promise<R>) {
  if (ONLY && !ONLY.test(name)) return;
  L.proxy.hook = undefined;
  logA.start();
  logB.start();
  const pubMark = L.proxy.publishes.length;
  let r: R;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, observed: `harness error: ${L.describeError(e)}` };
    detail(name, String((e as any)?.stack ?? e));
  }
  L.proxy.hook = undefined;
  await sleep(400);
  const reasons = [...logA.reasons().map((x) => `A:${x}`), ...logB.reasons().map((x) => `B:${x}`)];
  let pass = r.pass;
  if (
    r.reason &&
    !reasons.some((x) => (typeof r.reason === "string" ? x.includes(r.reason) : r.reason!.test(x)))
  ) {
    pass = false;
    r.observed += ` (expected env reason ${r.reason} missing)`;
  }
  const throttled = L.proxy.publishes
    .slice(pubMark)
    .filter((e) => e.status === 429 && e.actor.startsWith("env"));
  const line = `${name} | ${expected} | ${r.observed}${reasons.length ? ` [env: ${counts(reasons)}]` : ""}${throttled.length ? ` [env got ntfy 429 ×${throttled.length}]` : ""} | ${pass ? "PASS" : "FAIL"}`;
  if (!pass) failures++;
  fs.appendFileSync(OUT, line + "\n");
  console.log(line);
  detail(
    `== ${name}`,
    L.proxy.publishes
      .slice(pubMark)
      .map(
        (e) =>
          `${e.actor}→${e.topic.slice(0, 18)} ${e.kind} ${e.body.length}B ${e.forwarded} ${e.status ?? ""}`,
      ),
  );
}
const err = (o: L.Outcome) => (o.ok ? "succeeded" : L.describeError(o.error));
const envPublishesTo = (topic: string, since = 0) =>
  L.proxy.publishes.slice(since).filter((e) => e.topic === topic && e.actor.startsWith("env"));
const sealedBy = (actor: string, since: number) =>
  L.proxy.publishes.slice(since).filter((e) => e.actor === actor && e.kind === "sealed");
const flip = (body: string) => {
  const b = L.fromB64u(body);
  b[Math.min(b.length - 1, 150)] ^= 1;
  return L.b64u(b);
};
const pidA = () => L.pidOf("a");

// ------------------------------------------------------------------- setup
const proxyServer = await L.startProxy();
const minted: string[] = [];
/** A fresh link the gateway is already listening on (at most 16 may be open at once, so on demand). */
const take = async (env: "a" | "b" = "a", ttl = "45m") => {
  const link = L.mintLink(env, ["--ttl", ttl]);
  minted.push(link);
  if (!(await L.subscribed(env)))
    throw new Error(`gateway ${env} did not subscribe to its new link`);
  return link;
};
const D1link = await take();
const linkB = await take("b");
// Pinned from the links; nothing is fetched over ntfy before pairing any more.
const bundleA = L.envOfLink(D1link);
const bundleB = L.envOfLink(linkB);
const attacker = await L.keys();

// ------------------------------------------------------------------- honest baseline
let D1!: L.Pairing;
await attack("honest: pair (production dialer)", "pairs; verified channel", async () => {
  const o = await L.prodPair(D1link, "dev-1");
  if (o.ok) D1 = o.value;
  return {
    pass: o.ok && o.value.environmentId === bundleA.env,
    observed: o.ok
      ? `paired env=${o.value.environmentId.slice(0, 8)} in ${o.ms} ms, link ${L.linkState("a", L.parseLink(D1link).mb)}`
      : err(o),
  };
});
if (!D1) {
  console.log("honest pairing failed; stopping");
  process.exit(2);
}
await attack(
  "honest: reconnect + RPC server.getConfig",
  "channel up, getConfig answers",
  async () => {
    const o = await L.prodDial(D1, "dev-1");
    return {
      pass: o.ok && o.value.env === bundleA.env,
      observed: o.ok ? `getConfig env=${o.value.env.slice(0, 8)} in ${o.ms} ms` : err(o),
    };
  },
);
const pairDevice = async (actor: string, given?: string) => {
  const link = given ?? (await take());
  const o = await L.prodPair(link, actor);
  if (!o.ok) throw new Error(`pairing ${actor} failed: ${err(o)}`);
  return o.value as L.Pairing;
};
const D2 = await pairDevice("dev-2");
const D3 = await pairDevice("dev-3");
const D4 = await pairDevice("dev-4");
const D5 = await pairDevice("dev-5");
const DB = await pairDevice("dev-b", linkB);
console.log("paired dev-2..5 on A and dev-b on B");
const dev = (p: L.Pairing) => ({
  env: p.environmentId,
  to: p.pins.keys,
  mb: p.pins.mailbox as string,
  k: p.keys,
});

/** A raw client publishes `frame` to `topic` as `actor`, listening on `reply` for `ms`. */
const rawSend = async (
  topic: string,
  frame: Uint8Array | string,
  reply: Awaited<ReturnType<typeof L.replyListener>> | undefined,
  actor = "attacker",
  ms = 2500,
) => {
  const since = L.proxy.publishes.length;
  const body = typeof frame === "string" ? frame : L.b64u(frame);
  const res = await fetch(`${L.NT}/${topic}`, {
    method: "POST",
    body,
    headers: { "x-harness-actor": actor, cache: "no", firebase: "no" },
  });
  await res.text();
  await sleep(ms);
  const answers = reply ? envPublishesTo(reply.topic, since).length : 0;
  reply?.close();
  return { status: res.status, answers, received: reply?.frames.length ?? 0 };
};
const rawOffer = async (
  o: Partial<L.RawOfferInput> & {
    mb: string;
    sender: P.RtcKeys;
    env: string;
    to: P.RtcPublicKeys;
    typ: "offer" | "pair-offer";
  },
  actor = "attacker",
  ms = 2500,
) => {
  const reply = await L.replyListener(actor);
  const { frame } = await L.sealOffer({ reply: reply.topic, ...o } as L.RawOfferInput);
  return rawSend(o.mb, frame, reply, actor, ms);
};

// ------------------------------------------------------------------- signaling
let lastOffer: { body: string; topic: string; at: number } | undefined;
if (part("signaling")) {
  await attack(
    "spike/read: ntfy relays only ciphertext",
    "no SDP, candidates, codes or kids in any body",
    async () => {
      const since = L.proxy.publishes.length;
      const o = await L.prodDial(D1, "dev-1");
      const bodies = L.proxy.publishes.slice(since);
      const all = L.proxy.publishes
        .map((e) => Buffer.from(e.body, "base64url").toString("latin1"))
        .join("\n");
      const leaks = [
        /a=fingerprint/,
        /candidate/,
        /v=0\r/,
        /ice-ufrag/,
        /127\.0\.0\.1/,
        new RegExp(L.parseLink(D1link).token),
        /rtc1:/,
        /f10-reply-/,
        new RegExp(bundleA.env),
        new RegExp(bundleB.env),
      ].filter((re) => re.test(all));
      const honest = L.proxy.publishes.filter(
        (e) => !/^(attacker|flood|bundle-flooder|junk)/.test(e.actor),
      );
      const cleartext = honest.filter((e) => e.kind !== "sealed").length;
      return {
        pass: o.ok && leaks.length === 0 && cleartext === 0,
        observed: `${honest.length} honest bodies so far, cleartext=${cleartext}, leaks (incl. env ids) =${leaks.map(String).join(",") || "none"}`,
      };
    },
  );
  await attack(
    "spike/tamper-offer: flip a byte of the sealed offer",
    "env cannot open; client no_answer",
    async () => {
      L.proxy.hook = (e) => (e.actor === "dev-1" && e.kind === "sealed" ? flip(e.body) : e.body);
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /no_answer/.test(err(o)), observed: err(o), reason: "unopened" };
    },
  );
  await attack(
    "spike/tamper-answer: flip a byte of the sealed answer",
    "client rejects; unverified_answers",
    async () => {
      L.proxy.hook = (e) => (e.actor === "env-a" && e.kind === "sealed" ? flip(e.body) : e.body);
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /unverified_answers stage=answer/.test(err(o)), observed: err(o) };
    },
  );
  const swapLink = await take();
  await attack(
    "hostile ntfy answers the pair-offer first, signed with its own keys (KEM/sig swap)",
    "client ignores it; pairs with the link's env; pins = link keys",
    async () => {
      let injected = 0;
      L.proxy.hook = async (e) => {
        if (e.actor === "victim-swap" && e.kind === "sealed" && injected === 0) {
          // ntfy saw the link (knows the code) but can't open the offer, which is sealed to the pinned
          // KEM key, so it can't even learn the client's key: it answers sealed to its own instead.
          const forged = await L.run(
            P.sealMessage({
              payload: {
                v: 1,
                typ: "pair-answer",
                env: bundleA.env as any,
                kid: attacker.kid,
                iat: Date.now(),
                nonce: P.randomId(),
                re: P.randomId(),
                sdp: "v=0\r\n",
                keys: attacker.publicKeys,
                mb: e.topic as any,
                srv: { op: 1, sv: "x" },
              },
              sender: attacker,
              recipient: attacker.publicKeys as any,
              pairingCode: L.parseLink(swapLink).token,
            }),
          );
          for (const st of L.streamsFor((st) => st.actor === "victim-swap"))
            for (const t of st.topics) injected += L.inject(t, L.b64u(forged));
        }
        return e.body;
      };
      const o = await L.prodPair(swapLink, "victim-swap");
      const pinned =
        o.ok &&
        o.value.pins.keys.kem === bundleA.keys.kem &&
        o.value.pins.keys.sig === bundleA.keys.sig;
      return {
        pass: o.ok && pinned && injected > 0,
        observed: o.ok
          ? `forged answers injected=${injected}; paired with A; pins = link keys: ${pinned}`
          : err(o),
      };
    },
  );
  const wrongLink = await take();
  await attack(
    "spike/wrong code (guessed token in link)",
    "env cannot open; no session; link unspent",
    async () => {
      const f = L.parseLink(wrongLink);
      const before = L.liveSessions("a");
      const o = await L.prodPair("", "wrong-code", { fragment: { ...f, token: "ZZZZZZZZZZZZ" } });
      return {
        pass:
          !o.ok &&
          /no_answer stage=pairing/.test(err(o)) &&
          L.liveSessions("a") === before &&
          L.linkState("a", f.mb) === "unspent",
        observed: `${err(o)}; sessions ${before}→${L.liveSessions("a")}; link ${L.linkState("a", f.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "off-curve / truncated / old-kh key in link",
    "link refused locally; nothing sent to ntfy",
    async () => {
      const since = L.proxy.publishes.length;
      const f = L.parseLink(wrongLink);
      const offCurve = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ";
      const rows = [
        await L.prodPair("", "bad-link", { fragment: { ...f, kem: offCurve } }),
        await L.prodPair("", "bad-link", { fragment: { ...f, sig: f.sig.slice(0, 60) } }),
        await L.prodPair("", "bad-link", { fragment: { ...f, kh: "A".repeat(43) } }),
      ];
      const sent = L.proxy.publishes.slice(since).filter((e) => e.actor === "bad-link").length;
      return {
        pass: rows.every((o) => !o.ok && /LinkInvalid/.test(err(o))) && sent === 0,
        observed: `${rows.map(err).join(" | ")}; publishes=${sent}`,
      };
    },
  );
  await attack(
    "spike/hostile ntfy pairs itself with guessed codes",
    "env cannot open any; no session",
    async () => {
      const f = L.parseLink(wrongLink);
      const before = L.liveSessions("a");
      const r = [];
      for (const g of [
        "AAAAAAAAAAAA",
        "854BJ6QAEXX6",
        f.token.slice(0, 11) + (f.token.endsWith("2") ? "3" : "2"),
      ])
        r.push(
          await rawOffer(
            {
              typ: "pair-offer",
              mb: f.mb,
              env: bundleA.env,
              to: bundleA.keys,
              sender: attacker,
              pairingCode: g,
            },
            "attacker",
            800,
          ),
        );
      await sleep(1500);
      return {
        pass:
          r.every((x) => x.answers === 0) &&
          L.liveSessions("a") === before &&
          L.linkState("a", f.mb) === "unspent",
        observed: `answers=${r.map((x) => x.answers)}; sessions ${before}→${L.liveSessions("a")}; link ${L.linkState("a", f.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "spike/plaintext + garbage offers to a pairing mailbox",
    "dropped; no answer",
    async () => {
      const f = L.parseLink(wrongLink);
      const bodies = [
        JSON.stringify({ sdp: "v=0", nonce: "x", proof: "none" }),
        L.b64u(new TextEncoder().encode('{"sdp":"v=0"}')),
        L.b64u(new Uint8Array([7, 1, 2, 3])),
        L.b64u(new Uint8Array([1, 1, 2, 3])),
        L.b64u(new Uint8Array([0, 123, 34])),
      ];
      // Well-formed too: a complete pair-offer signed by the attacker, only never sealed. A gateway that
      // read anything unsealed would pair with it (mutation open-plain).
      const k = await L.keys();
      const listener = await L.replyListener("attacker");
      const { payload } = await L.sealOffer({
        typ: "pair-offer",
        env: f.env,
        to: L.envOfLink(wrongLink).keys,
        sender: k,
        reply: listener.topic,
        pairingCode: P.randomId(),
      });
      const { signature, json } = await L.signed(payload, k);
      bodies.push(
        json,
        L.b64u(L.bytes([0], json)),
        L.b64u(L.bytes([1], json)),
        L.b64u(L.bytes([1], signature, json)),
      );
      const r = [];
      for (const b of bodies) r.push(await rawSend(f.mb, b, undefined, "attacker", 300));
      listener.close();
      return {
        pass: L.linkState("a", f.mb) === "unspent" && listener.frames.length === 0,
        observed: `ntfy ${r.map((x) => x.status).join(",")}; link ${L.linkState("a", f.mb)}; answers ${listener.frames.length}`,
        reason: /unopened|malformed/,
      };
    },
  );
  await attack(
    "spike/duplicate offer (same ciphertext re-published within the window)",
    "first answered; duplicate refused (replay)",
    async () => {
      L.proxy.hook = (e) => {
        if (e.actor === "dev-1" && e.kind === "sealed")
          setTimeout(() => L.upstreamPublish(e.topic, e.body, "attacker"), 300);
        return e.body;
      };
      const since = L.proxy.publishes.length;
      const o = await L.prodDial(D1, "dev-1");
      await sleep(1500);
      const answers = L.proxy.publishes
        .slice(since)
        .filter((e) => e.actor === "env-a" && e.kind === "sealed").length;
      return {
        pass: o.ok && answers === 1,
        observed: `client ${o.ok ? "connected" : err(o)}; env answers=${answers}`,
        reason: "replay",
      };
    },
  );
  await attack(
    "spike/replay-old-offer: drop the fresh offer, deliver an older one",
    "env refuses (replay); client no_answer",
    async () => {
      const captured = L.proxy.publishes
        .filter((e) => e.actor === "dev-1" && e.kind === "sealed" && e.forwarded === "as-is")
        .at(-1)!;
      lastOffer = { body: captured.body, topic: captured.topic, at: captured.at };
      L.proxy.hook = (e) => (e.actor === "dev-1" && e.kind === "sealed" ? captured.body : e.body);
      const o = await L.prodDial(D1, "dev-1");
      return {
        pass: !o.ok && /no_answer/.test(err(o)),
        observed: `${err(o)} (old offer age ${Math.round((Date.now() - captured.at) / 1000)} s)`,
        reason: "replay",
      };
    },
  );
  await attack(
    "spike/drop the real answer, replay an older answer (wrong re)",
    "client rejects; unverified_answers",
    async () => {
      // A fresh answer from a dial just made: one left over from an earlier row was
      // over 60 s old, so the skew check refused it and the row never reached the `re` check.
      const warm = await L.prodDial(D1, "dev-1");
      if (!warm.ok) return { pass: false, observed: `warm-up dial failed: ${err(warm)}` };
      warm.value.peer.close();
      const old = L.proxy.publishes
        .filter((e) => e.actor === "env-a" && e.kind === "sealed" && e.forwarded === "as-is")
        .at(-1)!;
      L.proxy.hook = (e) => (e.actor === "env-a" && e.kind === "sealed" ? old.body : e.body);
      L.D.forgetDials(D1.environmentId, D1.pins.mailbox); // as after an app restart: a late answer to a dial it remembers is only ignored
      const o = await L.prodDial(D1, "dev-1");
      return {
        pass: !o.ok && /unverified_answers stage=answer rejected=1/.test(err(o)),
        observed: err(o),
      };
    },
  );
  await attack(
    "spike/reflect the offer back as the answer",
    "client rejects; unverified_answers",
    async () => {
      L.proxy.hook = (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        for (const s of L.streamsFor((s) => s.actor === "dev-1"))
          for (const t of s.topics) L.inject(t, e.body);
        return null;
      };
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /unverified_answers/.test(err(o)), observed: err(o) };
    },
  );
  await attack(
    "spike/feed the answer to the environment as an offer",
    "env cannot open it",
    async () => {
      L.proxy.hook = (e) => {
        if (e.actor === "env-a" && e.kind === "sealed")
          setTimeout(() => L.upstreamPublish(D1.pins.mailbox, e.body, "attacker"), 50);
        return e.body;
      };
      const o = await L.prodDial(D1, "dev-1");
      await sleep(1000);
      return { pass: o.ok, observed: `client ${o.ok ? "connected" : err(o)}`, reason: "unopened" };
    },
  );
  await attack(
    "spike/redirect the offer to another environment (B)",
    "B cannot open; client no_answer",
    async () => {
      L.proxy.hook = (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        L.upstreamPublish(DB.pins.mailbox, e.body, "attacker");
        return null;
      };
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /no_answer/.test(err(o)), observed: err(o), reason: "B:unopened" };
    },
  );
  await attack(
    "spike/downgrade: forged plaintext answers",
    "client rejects all; unverified_answers",
    async () => {
      const { sdp } = await L.rawSdp();
      const envKid = await L.run(P.keyId(D1.pins.keys.sig));
      L.proxy.hook = (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        const forged = JSON.stringify({ sdp, signature: "none" });
        // Everything an answer has, but unsealed, unsigned and for an unknown offer.
        const whole = JSON.stringify({
          v: 1,
          typ: "answer",
          env: D1.environmentId,
          kid: envKid,
          iat: Date.now(),
          nonce: P.randomId(),
          re: P.randomId(),
          srv: { op: 1, sv: "x" },
          sdp,
        });
        for (const s of L.streamsFor((s) => s.actor === "dev-1"))
          for (const t of s.topics) {
            L.inject(t, L.b64u(L.bytes([1], new Uint8Array(96), whole)));
            L.inject(t, L.b64u(L.bytes([1], whole)));
            L.inject(t, whole);
            L.inject(t, L.b64u(new TextEncoder().encode(forged)));
            L.inject(t, L.b64u(new Uint8Array([1, ...new TextEncoder().encode(forged)])));
            L.inject(t, forged);
          }
        return null;
      };
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /unverified_answers|no_answer/.test(err(o)), observed: err(o) };
    },
  );
}

// ------------------------------------------------------------------- pairing
const d2 = dev(D2);
if (part("pairing")) {
  const shortLink = await take("a", L.CONTROL ? "45m" : "20s");
  const shortLinkAt = Date.now();
  const raceLink = await take();
  await attack(
    "tampered link names the attacker's KEM key (QR swapped; outside the threat model)",
    "env cannot open; no session; link unspent",
    async () => {
      const f = L.parseLink(raceLink);
      const { compressPublicKey } = P as any;
      const kem = (await import("effect/Option")).getOrThrow(
        compressPublicKey(attacker.publicKeys.kem),
      );
      const before = L.liveSessions("a");
      const o = await L.prodPair("", "tampered-link", { fragment: { ...f, kem } });
      return {
        pass:
          !o.ok &&
          /no_answer stage=pairing/.test(err(o)) &&
          L.liveSessions("a") === before &&
          L.linkState("a", f.mb) === "unspent",
        observed: `${err(o)}; link ${L.linkState("a", f.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack("honest pairing on the same link afterwards", "pairs", async () => {
    const o = await L.prodPair(raceLink, "racer");
    return {
      pass: o.ok && o.value.environmentId === bundleA.env,
      observed: o.ok ? `paired in ${o.ms} ms` : err(o),
    };
  });
  await attack(
    "pair-offer replay after success (same link)",
    "no second session; mailbox no longer read",
    async () => {
      const offer = L.proxy.publishes
        .filter((e) => e.actor === "racer" && e.kind === "sealed")
        .at(-1)!;
      const before = L.liveSessions("a");
      const r = await rawSend(offer.topic, offer.body, undefined, "attacker", 2500);
      return {
        pass: L.liveSessions("a") === before,
        observed: `ntfy ${r.status}; sessions ${before}→${L.liveSessions("a")}`,
      };
    },
  );
  await attack(
    "code reuse after success (honest client, spent link)",
    "no answer; no session",
    async () => {
      const before = L.liveSessions("a");
      const o = await L.prodPair(raceLink, "reuser");
      return {
        pass: !o.ok && /no_answer stage=pairing/.test(err(o)) && L.liveSessions("a") === before,
        observed: `${err(o)}; sessions ${before}→${L.liveSessions("a")}`,
      };
    },
  );
  const linkX = await take();
  const linkY = await take();
  await attack(
    "pair-offer for link X sent to link Y's mailbox",
    "Y cannot open (PSK differs); neither link spent",
    async () => {
      const fx = L.parseLink(linkX),
        fy = L.parseLink(linkY);
      const k = await L.keys();
      const r = await rawOffer(
        {
          typ: "pair-offer",
          mb: fy.mb,
          env: bundleA.env,
          to: bundleA.keys,
          sender: k,
          pairingCode: fx.token,
        },
        "attacker",
        2500,
      );
      return {
        pass:
          r.answers === 0 &&
          L.linkState("a", fx.mb) === "unspent" &&
          L.linkState("a", fy.mb) === "unspent",
        observed: `answers=${r.answers}; X ${L.linkState("a", fx.mb)}, Y ${L.linkState("a", fy.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "pair-offer replay inside the 60 s window to a still-valid link (captured, answer dropped)",
    "replay refused; one session at most",
    async () => {
      // A real client's pair-offer is captured and delivered twice (the hostile ntfy keeps a copy).
      const fx = L.parseLink(linkX);
      let copy: string | undefined;
      L.proxy.hook = (e) => {
        if (e.actor === "replayed-pair" && e.kind === "sealed") copy = e.body;
        return e.body;
      };
      const before = L.liveSessions("a");
      const o = await L.prodPair(linkX, "replayed-pair");
      L.proxy.hook = undefined;
      const r = await rawSend(fx.mb, copy!, undefined, "attacker", 2000);
      return {
        pass: o.ok && L.liveSessions("a") === before + 1,
        observed: `honest ${o.ok ? "paired" : err(o)}; replay ntfy ${r.status}; sessions ${before}→${L.liveSessions("a")}`,
      };
    },
  );
  await attack(
    "pair-offer with wrong env id (cross-environment, B's id) to A's pairing mailbox",
    "A cannot open (info binds env)",
    async () => {
      const fy = L.parseLink(linkY);
      const r = await rawOffer(
        {
          typ: "pair-offer",
          mb: fy.mb,
          env: bundleB.env,
          to: bundleA.keys,
          sender: await L.keys(),
          pairingCode: fy.token,
        },
        "attacker",
        2500,
      );
      return {
        pass: r.answers === 0 && L.linkState("a", fy.mb) === "unspent",
        observed: `answers=${r.answers}; link ${L.linkState("a", fy.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "base-mode offer on a pairing mailbox",
    "cannot open (pairing mailbox expects PSK)",
    async () => {
      const fy = L.parseLink(linkY);
      const r = await rawOffer(
        { typ: "offer", mb: fy.mb, env: bundleA.env, to: bundleA.keys, sender: D2.keys },
        "attacker",
        2500,
      );
      return {
        pass: r.answers === 0 && L.linkState("a", fy.mb) === "unspent",
        observed: `answers=${r.answers}; link ${L.linkState("a", fy.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "PSK-mode pair-offer on a device mailbox",
    "cannot open (device mailbox expects base mode)",
    async () => {
      const fy = L.parseLink(linkY);
      const r = await rawOffer(
        {
          typ: "pair-offer",
          mb: D2.pins.mailbox,
          env: bundleA.env,
          to: bundleA.keys,
          sender: D2.keys,
          pairingCode: fy.token,
        },
        "attacker",
        2500,
      );
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "unopened" };
    },
  );
  await attack("legacy 0x00 bundle request on a device mailbox", "ignored; no reply", async () => {
    const reply = await L.replyListener("attacker");
    const r = await rawSend(
      D2.pins.mailbox,
      L.legacyBundleRequest(reply.topic),
      reply,
      "attacker",
      2000,
    );
    return { pass: r.received === 0, observed: `replies=${r.received}`, reason: "unopened" };
  });
  await attack(
    "pairing after link revoked (f10-gateway revoke)",
    "no answer; no session",
    async () => {
      const fy = L.parseLink(linkY);
      if (!L.CONTROL) L.revoke("a", L.linkIdOf(fy.mb));
      const before = L.liveSessions("a");
      const o = await L.prodPair(linkY, "after-revoke");
      return {
        pass: !o.ok && /no_answer stage=pairing/.test(err(o)) && L.liveSessions("a") === before,
        observed: `${err(o)}; link ${L.linkState("a", fy.mb)}`,
      };
    },
  );
  await attack("pairing after link expired (ttl 20 s)", "no answer; no session", async () => {
    const wait = 32_000 - (Date.now() - shortLinkAt);
    if (wait > 0) await sleep(wait);
    const before = L.liveSessions("a");
    const o = await L.prodPair(shortLink, "after-expiry");
    return {
      pass: !o.ok && /no_answer stage=pairing/.test(err(o)) && L.liveSessions("a") === before,
      observed: err(o),
    };
  });

  // ------------------------------------------------------------------- reconnect checks
  await attack("stale iat (now − 61 s)", "refused: stale", async () => {
    const r = await rawOffer(
      { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: d2.k, iat: Date.now() - 61_000 },
      "dev-2",
    );
    return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "stale" };
  });
  await attack("future iat (now + 61 s)", "refused: stale", async () => {
    const r = await rawOffer(
      { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: d2.k, iat: Date.now() + 61_000 },
      "dev-2",
    );
    return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "stale" };
  });
  await attack("control: iat now + 30 s (inside the window)", "answered", async () => {
    const r = await rawOffer(
      { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: d2.k, iat: Date.now() + 30_000 },
      "dev-2",
    );
    return { pass: r.answers === 1, observed: `answers=${r.answers}` };
  });
  await attack(
    "cross-environment offer (B's env id, sealed to A, on A's device mailbox)",
    "A cannot open",
    async () => {
      const r = await rawOffer(
        { typ: "offer", mb: d2.mb, env: bundleB.env, to: d2.to, sender: d2.k },
        "dev-2",
      );
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "unopened" };
    },
  );
  await attack(
    "cross-environment answer: B's signed answer injected into an A dial",
    "client rejects; unverified_answers",
    async () => {
      const bAnswer = L.proxy.publishes
        .filter((e) => e.actor === "env-b" && e.kind === "sealed")
        .at(-1)!;
      L.proxy.hook = (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        for (const s of L.streamsFor((s) => s.actor === "dev-1"))
          for (const t of s.topics) L.inject(t, bAnswer.body);
        return null;
      };
      const o = await L.prodDial(D1, "dev-1");
      return { pass: !o.ok && /unverified_answers/.test(err(o)), observed: err(o) };
    },
  );
  await attack(
    "typ confusion: answer-typed message (signed by device) on its device mailbox",
    "cannot open as an offer",
    async () => {
      const reply = await L.replyListener("dev-2");
      const payload = {
        v: 1,
        typ: "answer",
        env: d2.env,
        kid: d2.k.kid,
        iat: Date.now(),
        nonce: P.randomId(),
        re: P.randomId(),
        srv: { op: 1, sv: "0" },
        sdp: (await L.rawSdp()).sdp,
      };
      const frame = await L.run(P.sealMessage({ payload, sender: d2.k, recipient: d2.to } as any));
      const r = await rawSend(d2.mb, frame, reply, "dev-2");
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "unopened" };
    },
  );
  await attack(
    "typ confusion: captured pair-answer delivered as a reconnect answer",
    "client rejects; unverified_answers",
    async () => {
      // The dialing device's own pair-answer, just made: another device's is sealed to a key
      // this one doesn't hold, and an old one is stale, so neither reached the checks on the message type.
      const own = await pairDevice("typ-victim");
      const pairAnswer = L.proxy.publishes
        .filter((e) => e.actor === "env-a" && e.kind === "sealed")
        .at(-1)!;
      let injected = 0;
      L.proxy.hook = (e) => {
        if (e.actor !== "typ-victim" || e.kind !== "sealed") return e.body;
        for (const s of L.streamsFor((s) => s.actor === "typ-victim"))
          for (const t of s.topics) injected += L.inject(t, pairAnswer.body);
        return null;
      };
      const o = await L.prodDial(own, "typ-victim");
      return {
        pass: injected > 0 && !o.ok && /unverified_answers/.test(err(o)),
        observed: `injected ${injected}; ${err(o)}`,
      };
    },
  );
  await attack(
    "signature by another device's key, right kid (D2's kid, signed by D3)",
    "refused: signature",
    async () => {
      const r = await rawOffer(
        {
          typ: "offer",
          mb: d2.mb,
          env: d2.env,
          to: d2.to,
          sender: { ...D3.keys, kid: d2.k.kid } as any,
          kid: d2.k.kid,
        },
        "attacker",
      );
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "signature" };
    },
  );
  await attack(
    "right key, wrong kid (signed by D2, kid = D3's) on D2's mailbox",
    "refused: kid",
    async () => {
      // sealMessage refuses kid ≠ sender kid, so the sender object claims D3's kid but signs with D2's key.
      const r = await rawOffer(
        {
          typ: "offer",
          mb: d2.mb,
          env: d2.env,
          to: d2.to,
          sender: { ...d2.k, kid: D3.keys.kid } as any,
          kid: D3.keys.kid,
        },
        "attacker",
      );
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "kid" };
    },
  );
  await attack(
    "device D3's valid offer on D2's mailbox",
    "refused (signer is not the mailbox's device)",
    async () => {
      const r = await rawOffer(
        { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: D3.keys },
        "dev-3",
      );
      return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: "signature" };
    },
  );
  await attack("attacker keys, any kid, on a device mailbox", "refused", async () => {
    const r = await rawOffer(
      { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: attacker },
      "attacker",
    );
    return { pass: r.answers === 0, observed: `answers=${r.answers}`, reason: /signature|kid/ };
  });
  await attack(
    "forged refusal answer (attacker-signed, sealed to the client's real KEM key)",
    "client ignores it; connects with the real answer",
    async () => {
      L.proxy.hook = async (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        // Environment A's kid: with the attacker's own kid the client's kid check
        // refused it before the signature or `re` checks were reached. sealMessage only compares
        // payload.kid with sender.kid, so a spoofed sender object seals it (as sealOffer does).
        const envKid = await L.run(P.keyId(D1.pins.keys.sig));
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
              sdp: "",
              error: "orchestration_protocol_incompatible",
            },
            sender: { ...attacker, kid: envKid },
            recipient: D1.keys.publicKeys,
          } as any),
        );
        for (const s of L.streamsFor((s) => s.actor === "dev-1"))
          for (const t of s.topics) L.inject(t, L.b64u(forged));
        return e.body;
      };
      const o = await L.prodDial(D1, "dev-1");
      return { pass: o.ok, observed: o.ok ? "connected (forgery ignored)" : err(o) };
    },
  );
  // Every other forged answer either can't be
  // opened by the client (sealed to another key) or carries the wrong `re`, so none reaches the client's
  // signature check. White-box: the attacker here also holds environment A's KEM private key (read from
  // the isolated test gateway's state file), so it can open the offer and answer with the right `re`; only the
  // signature (pinned sig key) stands in its way. Outside the threat model (env KEM key compromise),
  // but it is the only way to show the client verifies who signed an answer.
  const envKemOnly = async () => {
    const env = await L.run((P as any).importRtcKeys(L.readState("a").keys));
    return { kem: env.kem, kid: env.kid as string };
  };
  await attack(
    "KEM-key compromise (white-box): attacker opens D1's offer, answers with the right re, signed by its own key",
    "client rejects (signature); unverified_answers",
    async () => {
      const envKem = await envKemOnly();
      const { sdp } = await L.rawSdp();
      let forged = 0;
      L.proxy.hook = async (e) => {
        if (e.actor !== "dev-1" || e.kind !== "sealed") return e.body;
        const offer: any = await L.run(
          P.openVerified({
            frame: L.fromB64u(e.body),
            environmentId: D1.environmentId,
            typ: "offer",
            recipient: envKem.kem,
            signer: D1.keys.publicKeys,
          } as any),
        );
        const frame = await L.run(
          P.sealMessage({
            payload: {
              v: 1,
              typ: "answer",
              env: D1.environmentId,
              kid: envKem.kid,
              iat: Date.now(),
              nonce: P.randomId(),
              re: offer.nonce,
              srv: { op: 1, sv: "x" },
              sdp,
            },
            sender: L.CONTROL
              ? ((await L.run((P as any).importRtcKeys(L.readState("a").keys))) as any)
              : { ...attacker, kid: envKem.kid },
            recipient: D1.keys.publicKeys,
          } as any),
        );
        forged += L.inject(offer.reply, L.b64u(frame));
        return null;
      };
      const o = await L.prodDial(D1, "dev-1");
      return {
        pass: forged > 0 && !o.ok && /unverified_answers/.test(err(o)),
        observed: `forged answers with the right re: ${forged}; ${err(o)}`,
      };
    },
  );
  const kemPairLink = await take();
  await attack(
    "KEM-key compromise (white-box): attacker opens a pair-offer (code from the link), answers as the env, signed by its own key",
    "client rejects (signature); pairing fails; link unspent",
    async () => {
      const envKem = await envKemOnly();
      const f = L.parseLink(kemPairLink);
      const { sdp } = await L.rawSdp();
      let forged = 0;
      L.proxy.hook = async (e) => {
        if (e.actor !== "kem-victim" || e.kind !== "sealed") return e.body;
        const offer: any = await L.run(
          P.openVerified({
            frame: L.fromB64u(e.body),
            environmentId: bundleA.env,
            typ: "pair-offer",
            recipient: envKem.kem,
            pairingCode: f.token,
          } as any),
        );
        const frame = await L.run(
          P.sealMessage({
            payload: {
              v: 1,
              typ: "pair-answer",
              env: bundleA.env,
              kid: envKem.kid,
              iat: Date.now(),
              nonce: P.randomId(),
              re: offer.nonce,
              srv: { op: 1, sv: "x" },
              sdp,
              keys: bundleA.keys,
              mb: f.mb,
            },
            sender: L.CONTROL
              ? ((await L.run((P as any).importRtcKeys(L.readState("a").keys))) as any)
              : { ...attacker, kid: envKem.kid },
            recipient: offer.keys,
            pairingCode: f.token,
          } as any),
        );
        forged += L.inject(offer.reply, L.b64u(frame));
        return null;
      };
      const o = await L.prodPair(kemPairLink, "kem-victim");
      return {
        pass:
          forged > 0 &&
          !o.ok &&
          /unverified_answers/.test(err(o)) &&
          L.linkState("a", f.mb) === "unspent",
        observed: `forged pair-answers with the right re: ${forged}; ${err(o)}; link ${L.linkState("a", f.mb)}`,
      };
    },
  );
  await attack(
    "answer with wrong re: answers of two concurrent dials swapped",
    "both clients reject; unverified_answers",
    async () => {
      const held: Array<{ topic: string; body: string }> = [];
      let offered!: () => void;
      const firstOffer = new Promise<void>((r) => (offered = r));
      L.proxy.hook = async (e) => {
        if (e.actor === "dev-1" && e.kind === "sealed") offered();
        if (e.actor !== "env-a" || e.kind !== "sealed") return e.body;
        held.push({ topic: e.topic, body: e.body });
        if (held.length === 2) {
          L.inject(held[0]!.topic, held[1]!.body);
          L.inject(held[1]!.topic, held[0]!.body);
        }
        return null;
      };
      // Two app processes with the same device's keys: one process's dials share a reply topic, where each finds its own.
      const first = L.prodDial(D1, "dev-1");
      await firstOffer;
      L.D.forgetDials(D1.environmentId, D1.pins.mailbox);
      const [a, b] = await Promise.all([first, L.prodDial(D1, "dev-1b")]);
      if (held[0]?.topic === held[1]?.topic)
        return { pass: false, observed: "nothing was swapped: both dials used one reply topic" };
      return {
        pass:
          !a.ok && !b.ok && /unverified_answers/.test(err(a)) && /unverified_answers/.test(err(b)),
        observed: `${err(a)} / ${err(b)}`,
      };
    },
  );
}
if (part("signaling")) {
  await attack("offer replay outside the 60 s window", "refused: stale", async () => {
    const wait = 62_000 - (Date.now() - lastOffer!.at);
    if (wait > 0) await sleep(wait);
    const since = L.proxy.publishes.length;
    const r = await rawSend(lastOffer!.topic, lastOffer!.body, undefined, "attacker", 2000);
    const answers = L.proxy.publishes
      .slice(since)
      .filter((e) => e.actor === "env-a" && e.kind === "sealed").length;
    return {
      pass: answers === 0,
      observed: `answers=${answers}; ntfy ${r.status}; age ${Math.round((Date.now() - lastOffer!.at) / 1000)} s`,
      reason: "stale",
    };
  });

  // ------------------------------------------------------------------- DTLS / MITM
  await attack(
    "MITM: answer SDP fingerprint swapped before DTLS (werift enforces)",
    "DTLS fails; peer_failed; no RPC",
    async () => {
      const { sdp } = await L.rawSdp();
      const other = /a=fingerprint:sha-256 (\S+)/.exec(sdp)![1]!;
      const o = await L.prodDial(D1, "dev-1", {
        mutateAnswer: (s) =>
          s.replace(/a=fingerprint:sha-256 \S+/g, `a=fingerprint:sha-256 ${other}`),
      });
      return { pass: !o.ok && /peer_failed/.test(err(o)), observed: `${err(o)} after ${o.ms} ms` };
    },
  );
  await attack(
    "MITM: DTLS presents a certificate other than the signed one (client's own check)",
    "certificate_mismatch",
    async () => {
      const o = await L.prodDial(D1, "dev-1", {
        fakeCertificates: () => [
          new Uint8Array(crypto.getRandomValues(new Uint8Array(300))).buffer,
        ],
      });
      return { pass: !o.ok && /certificate_mismatch/.test(err(o)), observed: err(o) };
    },
  );
  await attack(
    "client cert swap: signed offer from peer A, DTLS from peer B (server side)",
    "server DTLS/ICE refuses; no channel",
    async () => {
      // The signed offer is B's own SDP carrying A's fingerprint: ICE pairs on B's credentials, then B's
      // DTLS certificate does not match the signed fingerprint.
      const a = await L.rawSdp();
      const b = await L.rawSdp();
      const fpA = a.sdp.match(/^a=fingerprint:.*$/gm) ?? []; // swapped in place: the gateway refuses an SDP with its lines out of order
      const sdp = b.sdp.replace(/^a=fingerprint:.*$/gm, fpA[0]?.trimEnd() ?? "");
      if (fpA.length === 0 || sdp === b.sdp)
        return { pass: false, observed: "could not swap the fingerprint" };
      const reply = await L.replyListener("dev-2");
      const { payload, frame } = await L.sealOffer({
        typ: "offer",
        env: d2.env,
        to: d2.to,
        sender: d2.k,
        sdp: L.CONTROL ? b.sdp : sdp,
        reply: reply.topic,
      });
      await fetch(`${L.NT}/${d2.mb}`, {
        method: "POST",
        body: L.b64u(frame),
        headers: { "x-harness-actor": "dev-2", cache: "no" },
      }).then((r) => r.text());
      for (let i = 0; i < 50 && reply.frames.length === 0; i++) await sleep(100);
      reply.close();
      const ans: any = await L.run(
        P.openVerified({
          frame: reply.frames[0]!,
          environmentId: d2.env,
          typ: "answer",
          recipient: d2.k.kem,
          signer: d2.to,
        }),
      );
      let opened = false;
      const ice: string[] = [];
      b.dc.stateChanged?.subscribe?.((s: string) => s === "open" && (opened = true));
      (b.pc as any).iceConnectionStateChange?.subscribe?.((s: string) => ice.push(s));
      await b.pc.setRemoteDescription({ type: "answer", sdp: ans.sdp }).catch(() => undefined);
      for (let i = 0; i < 80 && !opened; i++) await sleep(100);
      const state = b.pc.connectionState;
      b.pc.close();
      a.pc.close();
      // ICE must have paired, or the server's DTLS check was never exercised.
      await sleep(300);
      const ended = logA.ended().filter((e) => e.ice);
      return {
        pass:
          !opened &&
          ice.some((s) => /connected|completed/.test(s)) &&
          payload.nonce === ans.re &&
          ended.some((e) => e.reason === "Dtls") &&
          !ended.some((e) => e.dtls),
        observed: `gateway ended it as ${JSON.stringify(ended)}; answer re ok; peer B ice ${ice.join(">") || "no events"}, connectionState=${state}, channel opened=${opened}`,
      };
    },
  );
}

// ------------------------------------------------------------------- revocation
if (part("revoke")) {
  // D1 holds every scope (a CLI link's default), so it may revoke others. Each way in ends the same.
  const D6 = await pairDevice("dev-6");
  const D7 = await pairDevice("dev-7");
  const ways: Array<[string, L.Pairing, string, (admin: any, id: string) => Promise<string>]> = [
    [
      "f10-auth device.revoke",
      D4,
      "dev-4",
      async (admin, id) => {
        const r = await L.authRequest(admin, "device.revoke", { sessionId: id });
        return r.ok ? JSON.stringify(r.value) : err(r);
      },
    ],
    [
      "f10-gateway revoke (CLI)",
      D6,
      "dev-6",
      async (_admin, id) => L.revoke("a", id).replace(id, "<id>"),
    ],
    [
      "Node's POST /api/auth/clients/revoke over the channel",
      D7,
      "dev-7",
      async (admin, id) => {
        const exec = T.executorOf(await T.openHttp(admin));
        const r: Response = await exec.request({
          method: "POST",
          path: "/api/auth/clients/revoke",
          headers: [["content-type", "application/json"]],
          body: new TextEncoder().encode(JSON.stringify({ sessionId: id })),
        });
        return `${r.status} ${(await r.text()).slice(0, 60)}`;
      },
    ],
  ];
  const revokeLive = (
    how: string,
    victim: L.Pairing,
    actor: string,
    go: (admin: any, id: string) => Promise<string>,
  ) =>
    attack(
      `revoke while the channel is live: ${how}`,
      "the victim's channel closes within 5 s; the admin's stays; the device is gone",
      async () => {
        const admin = await L.prodDial(D1, "dev-1", { keep: true });
        const o = await L.prodDial(victim, actor, { keep: true });
        if (!o.ok || !admin.ok)
          return { pass: false, observed: `setup dial failed: ${err(o)} / ${err(admin)}` };
        const ch = o.value.peer.channel;
        await sleep(1000);
        const before =
          ch.readyState === "open" &&
          L.devices("a").clientSessions.some((s) => s.client.label === actor && s.connected);
        const number = Math.max(...L.peerNumbers("a").opened); // the victim dialed last
        const t = Date.now();
        const rev = L.CONTROL
          ? "skipped (control)"
          : await go(admin.value.peer, L.sessionOf("a", actor)!);
        // Both ends, before this side closes anything: the client's channel and the gateway's own log.
        const ended = () => L.peerNumbers("a").ended.has(number);
        let clientMs: number | undefined, gatewayMs: number | undefined;
        while (Date.now() - t < 5000 && (clientMs === undefined || gatewayMs === undefined)) {
          if (clientMs === undefined && ch.readyState !== "open") clientMs = Date.now() - t;
          if (gatewayMs === undefined && ended()) gatewayMs = Date.now() - t;
          await sleep(20);
        }
        const adminOpen = admin.value.peer.channel.readyState === "open";
        const listed = L.sessionOf("a", actor) !== undefined;
        admin.value.peer.close();
        o.value.peer.close();
        return {
          pass: before && clientMs !== undefined && gatewayMs !== undefined && adminOpen && !listed,
          observed: `live before=${before}; revoke ${rev}; client channel ${ch.readyState} after ${clientMs ?? "never"} ms, gateway ended the peer after ${gatewayMs ?? "never"} ms; admin's still open=${adminOpen}; device listed=${listed}`,
        };
      },
    );
  for (const way of ways) await revokeLive(...way);
  const envSealed = (since: number) =>
    L.proxy.publishes.slice(since).filter((e) => e.actor === "env-a" && e.kind === "sealed").length;
  let revokedReplies = 0;
  await attack("revoked device reconnects", 'signed refusal "revoked"; no peer built', async () => {
    const n0 = await L.probePeer("a", D1, "dev-1");
    const since = L.proxy.publishes.length;
    const o = await L.prodDial(D4, "dev-4");
    const answers = envSealed(since);
    revokedReplies += answers;
    const built = (await L.probePeer("a", D1, "dev-1")) - n0 - 1;
    return {
      pass: !o.ok && /refusal=revoked/.test(err(o)) && answers === 1 && built === 0,
      observed: `${err(o)}; env replies=${answers}; peers built for it: ${built}`,
    };
  });
  const d4 = dev(D4);
  await attack(
    "replayed revoked-kid offer (the offer just refused, re-published inside 60 s)",
    "no second reply; refused: replay",
    async () => {
      const captured = L.proxy.publishes
        .filter((e) => e.actor === "dev-4" && e.topic === d4.mb && e.kind === "sealed")
        .at(-1)!;
      const since = L.proxy.publishes.length;
      await rawSend(d4.mb, captured.body, undefined, "attacker");
      const replies = envSealed(since);
      revokedReplies += replies;
      return { pass: replies === 0, observed: `env replies=${replies}`, reason: "replay" };
    },
  );
  await attack(
    "forged offer from a revoked kid (attacker keys, D4's kid) on D4's mailbox",
    "no reply; refused: signature",
    async () => {
      const since = L.proxy.publishes.length;
      const r = await rawOffer(
        {
          typ: "offer",
          mb: d4.mb,
          env: d4.env,
          to: d4.to,
          sender: { ...attacker, kid: d4.k.kid } as any,
          kid: d4.k.kid,
        },
        "attacker",
      );
      const replies = envSealed(since);
      revokedReplies += replies;
      return {
        pass: replies === 0 && r.received === 0,
        observed: `env replies=${replies}`,
        reason: "signature",
      };
    },
  );
  await attack("tampered revoked-kid offer (byte flipped)", "no reply; cannot open", async () => {
    const reply = await L.replyListener("dev-4");
    const { frame } = await L.sealOffer({
      typ: "offer",
      mb: d4.mb,
      env: d4.env,
      to: d4.to,
      sender: d4.k,
      reply: reply.topic,
    } as any);
    const since = L.proxy.publishes.length;
    await rawSend(d4.mb, flip(L.b64u(frame)), reply, "dev-4");
    const replies = envSealed(since);
    revokedReplies += replies;
    return { pass: replies === 0, observed: `env replies=${replies}`, reason: "unopened" };
  });
  await attack(
    "revoked-reply cap under flood: 20 valid signed offers from the revoked device",
    "≤3 replies per device per day in total; rest dropped (revoked reply cap); no peer",
    async () => {
      const n0 = await L.probePeer("a", D1, "dev-1");
      const since = L.proxy.publishes.length;
      const sent = await Promise.all(
        Array.from({ length: 20 }, () =>
          rawOffer(
            { typ: "offer", mb: d4.mb, env: d4.env, to: d4.to, sender: d4.k },
            "dev-4",
            3000,
          ),
        ),
      );
      const replies = envSealed(since);
      revokedReplies += replies;
      const capped = logA.reasons().filter((x) => x === "revoked reply cap").length;
      const delivered = sent.filter((x) => x.status === 200).length;
      const built = (await L.probePeer("a", D1, "dev-1")) - n0 - 1;
      return {
        pass:
          revokedReplies === 3 && replies === 2 && capped === delivered - replies && built === 0,
        observed: `flood replies=${replies}, total revoked replies=${revokedReplies}, capped=${capped} of ${delivered} delivered, ntfy statuses ${counts(sent.map((x) => String(x.status)))}, peers built for them: ${built}`,
        reason: "revoked reply cap",
      };
    },
  );

  // ------------------------------------------------------------------- caps
  // The gateway's caps (signaling/limits.rs): 8 live peers per device session (a peer counts once its
  // "rpc" channel opened), 16 pending peers overall.
  await attack(
    "cap: 8 live channels from one device, then a 9th offer",
    "8 open; 9th dropped busy; a slot freed by a close is usable again",
    async () => {
      const open: any[] = [];
      for (let i = 0; i < (L.CONTROL ? 7 : 8); i++) {
        const o = await L.prodDial(D2, `dev-2-${i}`, { keep: true, rpc: false });
        if (!o.ok) return { pass: false, observed: `dial ${i + 1} failed: ${err(o)}` };
        // The gateway counts a peer once its rpc channel carried data both ways.
        await L.run(L.rpcGetConfig(o.value.peer.channel));
        open.push(o.value.peer);
      }
      const live = L.status("a").liveChannels;
      const ninth = await rawOffer(
        { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: d2.k },
        "dev-2-9",
      );
      const still = open.filter((p) => p.channel.readyState === "open").length;
      open.pop().close();
      await sleep(1500);
      const again = await rawOffer(
        { typ: "offer", mb: d2.mb, env: d2.env, to: d2.to, sender: d2.k },
        "dev-2-10",
      );
      open.forEach((p) => p.close());
      return {
        pass: live === 8 && ninth.answers === 0 && still === 8 && again.answers === 1,
        observed: `live channels ${live}; 9th offer answers=${ninth.answers}, the 8 still open=${still}; after closing one: answers=${again.answers}`,
        reason: "busy",
      };
    },
  );
  const capLink = await take();
  let filledAt = 0;
  let filled: Array<Awaited<ReturnType<typeof L.silentPeer>>> = [];
  await attack(
    "cap: 16 pending peers (ICE up, DTLS silent), then a 17th offer and a pair-offer",
    "16 answered; 17th and the pair-offer dropped busy; code NOT spent; no session",
    async () => {
      await L.noPeersLeft("a", D1, "dev-1"); // raw offers of earlier rows hold a slot for 20 s
      const f = L.parseLink(capLink);
      const before = L.liveSessions("a");
      filledAt = Date.now();
      filled = await Promise.all(
        [D1, D2, D3, D5].flatMap((p, d) =>
          Array.from({ length: L.CONTROL ? 3 : 4 }, (_, i) =>
            L.silentPeer(dev(p), `capfill-${d}-${i}`),
          ),
        ),
      );
      const fillMs = Date.now() - filledAt;
      const k = await L.keys();
      const [extra, pair] = await Promise.all([
        rawOffer(
          { typ: "offer", mb: dev(D5).mb, env: bundleA.env, to: bundleA.keys, sender: D5.keys },
          "cap-17",
        ),
        rawOffer(
          {
            typ: "pair-offer",
            mb: f.mb,
            env: bundleA.env,
            to: bundleA.keys,
            sender: k,
            pairingCode: f.token,
          },
          "cap-pair-raw",
        ),
      ]);
      const busy = logA.reasons().filter((x) => x === "busy").length;
      const answered = filled.filter((x) => x.answered).length,
        ice = filled.filter((x) => x.ice).length;
      return {
        pass:
          answered === 16 &&
          ice === 16 &&
          extra.answers === 0 &&
          pair.answers === 0 &&
          busy === 2 &&
          L.linkState("a", f.mb) === "unspent" &&
          L.liveSessions("a") === before,
        observed: `${answered}/16 answered, ICE up on ${ice} in ${fillMs} ms; 17th answers=${extra.answers}, pair-offer answers=${pair.answers}, dropped busy=${busy}; link ${L.linkState("a", f.mb)}; sessions ${before}→${L.liveSessions("a")}`,
        reason: "busy",
      };
    },
  );
  await attack(
    "cap recovery: the silent peers hit the gateway's connect timeout (20 s), then the same link pairs and D1 reconnects",
    "16 ended by ConnectTimeout with ICE up, 18–25 s after the fill; both succeed",
    async () => {
      if (filled.length === 0) return { pass: false, observed: "needs the fill row" };
      let ended: ReturnType<L.ServerLog["ended"]> = [];
      let firstMs = 0;
      while (Date.now() - filledAt < 28_000) {
        ended = logA.ended().filter((e) => e.ice && !e.dtls);
        if (ended.length > 0 && !firstMs) firstMs = Date.now() - filledAt;
        if (ended.length >= 16) break;
        await sleep(200);
      }
      const lastMs = Date.now() - filledAt;
      const p = await L.prodPair(capLink, "cap-pair");
      const d = await L.prodDial(D1, "dev-1");
      for (const x of filled) x.pc.close().catch(() => undefined);
      const timedOut = ended.filter((e) => e.reason === "ConnectTimeout").length;
      return {
        pass: timedOut === 16 && firstMs >= 18_000 && lastMs <= 25_000 && p.ok && d.ok,
        observed: `${timedOut}/16 ended by ConnectTimeout (ice true, dtls false) ${(firstMs / 1000).toFixed(1)}–${(lastMs / 1000).toFixed(1)} s after the fill; pair ${p.ok ? "ok" : err(p)}; reconnect ${d.ok ? "ok" : err(d)}`,
      };
    },
  );
  // Last: it takes every device of A but D1 with it.
  await revokeLive(
    "Node's POST /api/auth/clients/revoke-others over the channel",
    await pairDevice("dev-8"),
    "dev-8",
    async (admin) => {
      const exec = T.executorOf(await T.openHttp(admin));
      const r: Response = await exec.request({
        method: "POST",
        path: "/api/auth/clients/revoke-others",
        headers: [["content-type", "application/json"]],
        body: new TextEncoder().encode("{}"),
      });
      return `${r.status} ${(await r.text()).slice(0, 60)}`;
    },
  );
}

// ------------------------------------------------------------------- brute force + flood
if (part("flood")) {
  const bfLink = await take();
  const bfSdp = (await L.rawSdp()).sdp;
  await attack(
    "code brute force, one attacker IP through ntfy (realistic rate)",
    "ntfy throttles; env opens none",
    async () => {
      const f = L.parseLink(bfLink);
      const k = await L.keys();
      const frames: string[] = [];
      for (let i = 0; i < 60; i++) {
        const code = Array.from(
          { length: 12 },
          () => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[Math.floor(Math.random() * 32)],
        ).join("");
        frames.push(
          L.b64u(
            (
              await L.sealOffer({
                typ: "pair-offer",
                env: bundleA.env,
                to: bundleA.keys,
                sender: k,
                pairingCode: code,
                reply: P.newReplyTopic(),
                sdp: bfSdp,
              })
            ).frame,
          ),
        );
      }
      const t = Date.now();
      const st: Record<number, number> = {};
      for (const body of frames) {
        const r = await L.upstreamPublish(f.mb, body, "bruteforcer");
        st[r.status] = (st[r.status] ?? 0) + 1;
      }
      const secs = (Date.now() - t) / 1000;
      const accepted = st[200] ?? 0;
      measurements.push(
        `brute force via ntfy, one IP: ${accepted} of 60 guesses accepted by ntfy in ${secs.toFixed(1)} s (statuses ${JSON.stringify(st)}); sustained ≤ 1 guess / 10 s / IP after the 30 burst, ≤ 500 / day / IP (visitor-message-daily-limit)`,
      );
      return {
        pass: L.linkState("a", f.mb) === "unspent",
        observed: `ntfy statuses ${JSON.stringify(st)} in ${secs.toFixed(1)} s; link ${L.linkState("a", f.mb)}`,
        reason: "unopened",
      };
    },
  );
  await attack(
    "code brute force, hostile ntfy injects straight into env's stream (upper bound)",
    "env opens none; measures env guesses/s",
    async () => {
      const f = L.parseLink(bfLink);
      const k = await L.keys();
      const frames: string[] = [];
      for (let i = 0; i < 200; i++) {
        const code = Array.from(
          { length: 12 },
          () => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[Math.floor(Math.random() * 32)],
        ).join("");
        frames.push(
          L.b64u(
            (
              await L.sealOffer({
                typ: "pair-offer",
                env: bundleA.env,
                to: bundleA.keys,
                sender: k,
                pairingCode: code,
                reply: P.newReplyTopic(),
                sdp: bfSdp,
              })
            ).frame,
          ),
        );
      }
      const pid = pidA();
      const c0 = L.familyCpuTicks(pid),
        t = Date.now();
      let sent = 0;
      const N = 3000;
      for (let i = 0; i < N; i++) {
        sent += L.inject(f.mb, frames[i % frames.length]!) > 0 ? 1 : 0;
        if (i % 50 === 49) await sleep(10);
      }
      await sleep(3000);
      const secs = (Date.now() - t) / 1000;
      const cpu = (L.familyCpuTicks(pid) - c0) / 100;
      const reasons = logA.reasons();
      const unopened = reasons.filter((r) => r === "unopened").length;
      const busy = reasons.filter((r) => r === "busy").length;
      const rate = unopened / secs;
      const years = 2 ** 60 / 2 / Math.max(rate, 1) / 3.15e7;
      measurements.push(
        `brute force injected by hostile ntfy: ${sent} frames → env tried ${unopened} codes (${busy} dropped busy) in ${secs.toFixed(1)} s = ${rate.toFixed(0)} guesses/s, env CPU ${cpu.toFixed(1)} s (${((cpu / secs) * 100).toFixed(0)}% of a core); 50% of 2^60 codes at this rate ≈ ${years.toExponential(1)} years vs a 5 min default link TTL`,
      );
      return {
        pass: L.linkState("a", f.mb) === "unspent",
        observed: `env tried ${unopened}, dropped busy ${busy}, ${rate.toFixed(0)}/s, CPU ${((cpu / secs) * 100).toFixed(0)}%; link ${L.linkState("a", f.mb)}`,
      };
    },
  );
  const floodLink = await take();
  const floodSide = await take();
  await attack(
    "junk flood to a pairing mailbox (many IPs via ntfy) while honest traffic runs",
    "env stays responsive: honest reconnect + pairing on another link succeed",
    async () => {
      const f = L.parseLink(floodLink);
      const pid = pidA();
      const rss0 = L.rssMb(pid),
        c0 = L.familyCpuTicks(pid),
        t = Date.now();
      let stop = false;
      const st: Record<number, number> = {};
      let n = 0;
      const flooder = async (w: number) => {
        while (!stop) {
          const body = L.b64u(new Uint8Array([1, ...crypto.getRandomValues(new Uint8Array(1800))]));
          const r = await L.upstreamPublish(f.mb, body, `flood-${w}-${n++ % 40}`).catch(() => ({
            status: 0,
          }));
          st[r.status] = (st[r.status] ?? 0) + 1;
        }
      };
      const workers = Array.from({ length: 16 }, (_, w) => flooder(w));
      await sleep(2000);
      const health0 = Date.now();
      if (L.CONTROL) L.setConfig("a", "remote-enabled", "false");
      const health = L.status("a").subscription;
      if (L.CONTROL) L.setConfig("a", "remote-enabled", "true");
      const healthMs = Date.now() - health0;
      const d = await L.prodDial(D1, "dev-1");
      const p = await L.prodPair(floodSide, "during-flood");
      stop = true;
      await Promise.all(workers);
      const secs = (Date.now() - t) / 1000;
      const cpu = (L.familyCpuTicks(pid) - c0) / 100;
      const reasons = logA.reasons();
      measurements.push(
        `junk flood: ${Object.values(st).reduce((a, b) => a + b, 0)} publishes in ${secs.toFixed(1)} s (ntfy statuses ${JSON.stringify(st)}); env CPU ${((cpu / secs) * 100).toFixed(0)}% of a core, RSS ${rss0.toFixed(0)}→${L.rssMb(pid).toFixed(0)} MB, env dropped ${reasons.length} (${counts(reasons.map((r) => r.replace(/^WARN .*/, "warn")))}); gateway status "${health}" in ${healthMs} ms; honest reconnect ${d.ok ? d.ms + " ms" : err(d)}, honest pairing ${p.ok ? p.ms + " ms" : err(p)}`,
      );
      return {
        pass: d.ok && p.ok && health === "live" && L.linkState("a", f.mb) === "unspent",
        observed: `status "${health}" in ${healthMs} ms; honest reconnect ${d.ok ? "ok " + d.ms + " ms" : err(d)}, pairing ${p.ok ? "ok" : err(p)}, CPU ${((cpu / secs) * 100).toFixed(0)}%`,
      };
    },
  );
  await attack(
    "junk + legacy bundle requests to a pairing mailbox (one IP)",
    "zero environment publishes",
    async () => {
      const f = L.parseLink(floodLink);
      await sleep(10_500);
      const reply = await L.replyListener("bundle-flooder");
      const since = L.proxy.publishes.length;
      const st: Record<number, number> = {};
      for (let i = 0; i < 40; i++) {
        const body =
          i % 2 === 0
            ? L.b64u(L.legacyBundleRequest(reply.topic))
            : L.b64u(new Uint8Array([1, ...crypto.getRandomValues(new Uint8Array(600))]));
        const r = await L.upstreamPublish(f.mb, body, "bundle-flooder");
        st[r.status] = (st[r.status] ?? 0) + 1;
      }
      await sleep(3000);
      reply.close();
      const envPublishes = L.proxy.publishes
        .slice(since)
        .filter((e) => e.actor.startsWith("env")).length;
      return {
        pass: reply.frames.length === 0 && envPublishes === 0,
        observed: `ntfy ${JSON.stringify(st)}; replies ${reply.frames.length}; env publishes ${envPublishes}`,
        reason: "unopened",
      };
    },
  );

  // ------------------------------------------------------------------- hostile ntfy stream abuse
  await attack(
    "oversized frame (100 KB message) injected into env's stream",
    "ignored; env keeps working",
    async () => {
      const pid = pidA();
      const rss0 = L.rssMb(pid);
      const n = L.inject(D1.pins.mailbox, "A".repeat(100_000));
      await sleep(1000);
      const d = await L.prodDial(D1, "dev-1");
      return {
        pass: n > 0 && d.ok,
        observed: `injected into ${n} stream(s); RSS ${rss0.toFixed(0)}→${L.rssMb(pid).toFixed(0)} MB; reconnect ${d.ok ? "ok" : err(d)}`,
      };
    },
  );
  await attack(
    "endless ntfy line (no newline, 4 MB) into env's stream",
    "env drops the stream (line bound), resubscribes, keeps working",
    async () => {
      const pid = pidA();
      const rss0 = L.rssMb(pid);
      const subs0 = L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length;
      const targets = L.streamsFor((s) => s.actor === "env-a");
      const chunk = "x".repeat(64 * 1024);
      const t = Date.now();
      for (let i = 0; i < 64; i++)
        for (const s of targets) if (!s.res.destroyed) s.res.write(chunk);
      for (
        let i = 0;
        i < 100 && L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length === subs0;
        i++
      )
        await sleep(100);
      const resubscribed =
        L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length - subs0;
      const resubMs = Date.now() - t;
      await sleep(3000);
      const d = await L.prodDial(D1, "dev-1");
      // Within 3 s: the line bound drops the stream at once; without it a later,
      // unrelated resubscribe inside the 10 s wait still passed the row.
      return {
        pass: resubscribed > 0 && resubMs < 3000 && d.ok,
        observed: `env resubscribed ${resubscribed}× after ${resubMs} ms; RSS ${rss0.toFixed(0)}→${L.rssMb(pid).toFixed(0)} MB; reconnect ${d.ok ? "ok" : err(d)}`,
      };
    },
  );
  await attack(
    "endless ntfy line into the client's reply stream",
    "client fails closed (signaling protocol), no hang",
    async () => {
      L.proxy.hook = (e) => {
        if (e.actor === "dev-1" && e.kind === "sealed") {
          const chunk = "y".repeat(64 * 1024);
          for (const s of L.streamsFor((s) => s.actor === "dev-1"))
            for (let i = 0; i < 16; i++) s.res.write(chunk);
          return null;
        }
        return e.body;
      };
      const o = await L.prodDial(D1, "dev-1");
      // Under 5 s: the line bound fails the dial at once; without it the dial ran
      // into the 15 s answer timeout, which the old 20 s bound accepted.
      return { pass: !o.ok && o.ms < 5_000, observed: `${err(o)} after ${o.ms} ms` };
    },
  );
  await attack(
    "ntfy stream cut (proxy closes env's subscription)",
    "env resubscribes; next dial works",
    async () => {
      const subs0 = L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length;
      for (const s of L.streamsFor((s) => s.actor === "env-a")) s.res.destroy();
      for (
        let i = 0;
        i < 100 && L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length === subs0;
        i++
      )
        await sleep(100);
      await sleep(1000);
      const d = await L.prodDial(D1, "dev-1");
      return {
        pass: d.ok,
        observed: `resubscribed ${L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a").length - subs0}×; reconnect ${d.ok ? "ok" : err(d)}`,
      };
    },
  );

  // ------------------------------------------------------------------- ntfy ACLs (anonymous, direct)
  await attack(
    "ACL: anonymous subscribe / poll / wildcard on mailboxes; publish to reply; env token cross-use",
    "all denied (403); 4K limit holds; no answer is kept",
    async () => {
      const N = `http://${L.UPSTREAM.host}:${L.UPSTREAM.port}`;
      const h = { "x-forwarded-for": "10.9.9.9" };
      const tok = fs.readFileSync(`${L.H}/ntfy/token-a.txt`, "utf8").trim();
      const tokB = fs.readFileSync(`${L.H}/ntfy/token-b.txt`, "utf8").trim();
      const st = async (p: string, init: RequestInit = {}) => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 1500);
        try {
          const r = await fetch(N + p, {
            ...init,
            headers: { ...h, ...(init.headers as any) },
            signal: ac.signal,
          });
          clearTimeout(timer);
          ac.abort();
          return r.status;
        } catch {
          return -1;
        }
      };
      const mb = D1.pins.mailbox;
      const res: Record<string, number> = {
        "anon subscribe device mailbox": await st(`/${mb}/json`),
        "anon poll mailbox since=all": await st(`/${mb}/json?poll=1&since=all`),
        "anon wildcard f10-in-*": await st(`/f10-in-*/json?poll=1`),
        "anon publish reply topic": await st(`/${P.newReplyTopic()}`, {
          method: "POST",
          body: "AQ",
        }),
        "anon publish unrelated": await st(`/other-topic`, { method: "POST", body: "x" }),
        "env A token publish mailbox": await st(`/${mb}`, {
          method: "POST",
          body: "AQ",
          headers: { authorization: `Bearer ${tok}` },
        }),
        "env B token read A's mailbox": await st(`/${mb}/json?poll=1`, {
          headers: { authorization: `Bearer ${tokB}` },
        }),
        "env A token poll own mailbox since=all": await st(`/${mb}/json?poll=1&since=all`, {
          headers: { authorization: `Bearer ${tok}` },
        }),
        "anon 4097 B body": await st(`/${mb}`, { method: "POST", body: "A".repeat(4097) }),
        "anon 4095 B body": await st(`/${mb}`, {
          method: "POST",
          body: "A".repeat(4095),
          headers: { cache: "no" },
        }),
      };
      const want: Record<string, number[]> = {
        "anon subscribe device mailbox": [403],
        "anon poll mailbox since=all": [403],
        "anon wildcard f10-in-*": [403, 400, 404],
        "anon publish reply topic": [403],
        "anon publish unrelated": [403],
        "env A token publish mailbox": [403],
        "env B token read A's mailbox": [403],
        "env A token poll own mailbox since=all": [200],
        "anon 4097 B body": [413, 400],
        "anon 4095 B body": [200],
      };
      const bad = Object.entries(res).filter(([k, v]) => !want[k]!.includes(v));
      // ntfy keeps offers for a minute. A message sent with cache=no, as every answer is, must leave nothing behind.
      const cached = await fetch(`${N}/${mb}/json?poll=1&since=all`, {
        headers: { ...h, authorization: `Bearer ${tok}` },
      }).then((r) => r.text());
      const answers = L.proxy.publishes.filter(
        (e) => e.actor === "env-a" && e.forwarded === "as-is" && e.status === 200,
      );
      const answered = [...new Set(answers.map((e) => e.topic))].slice(-5);
      const kept = await Promise.all(
        answered.map((topic) =>
          fetch(`${N}/${topic}/json?poll=1&since=all`, { headers: h }).then(async (r) => ({
            status: r.status,
            body: await r.text(),
          })),
        ),
      );
      const clean =
        answered.length > 0 && kept.every((k) => k.status === 200 && k.body.trim() === "");
      return {
        pass: bad.length === 0 && !cached.includes("A".repeat(100)) && clean,
        observed: `${Object.entries(res)
          .map(([k, v]) => `${k}=${v}`)
          .join(
            "; ",
          )}; offers kept=${cached.trim() ? cached.trim().split("\n").length : 0}; ${answered.length} reply topics, answers kept=${!clean}`,
      };
    },
  );

  // ------------------------------------------------------------------- restart replay (accepted risk)
  await attack(
    "server restart, then replay an offer inside 60 s (accepted risk: replay state in memory)",
    "env answers the replay (records risk); attacker cannot open the answer",
    async () => {
      const since = L.proxy.publishes.length;
      const d = await L.prodDial(D2, "dev-2");
      const offer = L.proxy.publishes
        .slice(since)
        .find((e) => e.actor === "dev-2" && e.kind === "sealed")!;
      const pid = pidA();
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 100; i++) {
        try {
          process.kill(pid, 0);
          await sleep(100);
        } catch {
          break;
        }
      }
      const sub0 = L.proxy.subscribeStatuses.filter(
        (s) => s.actor === "env-a" && s.status === 200,
      ).length;
      const killedAt = Date.now();
      if (!L.CONTROL)
        await new Promise<void>((resolve, reject) =>
          spawn(`${process.env.HARNESS}/common/server-restart.sh`, ["a"], { stdio: "ignore" })
            .on("error", reject)
            .on("exit", (code) =>
              code === 0 ? resolve() : reject(new Error(`restart exited ${code}`)),
            ),
        );
      for (
        let i = 0;
        i < 300 &&
        L.proxy.subscribeStatuses.filter((s) => s.actor === "env-a" && s.status === 200).length ===
          sub0 &&
        !L.CONTROL;
        i++
      )
        await sleep(200);
      // Until Node has said HELLO every offer is dropped ("Node is not ready"), which would hide the risk.
      const d3 = dev(D3);
      let ready = false;
      while (!ready && Date.now() - offer.at < 50_000) {
        // Each try opens a reply subscription, which this strict ntfy limits (429).
        ready = await rawOffer(
          { typ: "offer", mb: d3.mb, env: d3.env, to: d3.to, sender: d3.k },
          "dev-3",
          1500,
        ).then(
          (x) => x.answers === 1,
          () => false,
        );
        if (!ready) await sleep(3000);
      }
      const age = Date.now() - offer.at;
      const restartMs = Date.now() - killedAt;
      const since2 = L.proxy.publishes.length;
      await L.upstreamPublish(offer.topic, offer.body, "attacker");
      await sleep(3000);
      const answered = L.proxy.publishes
        .slice(since2)
        .filter((e) => e.actor === "env-a" && e.kind === "sealed").length;
      return {
        pass: d.ok && ready && age < 60_000,
        observed: `restarted and answering again in ${Math.round(restartMs / 1000)} s (offer age ${Math.round(age / 1000)} s); replay answered=${answered} (sealed to the device's key; attacker learns nothing, costs one pending peer for 30 s)`,
      };
    },
  );
}

// ------------------------------------------------------------------- logs
/** Whatever Node wrote under its own logs folder. */
const nodeLogs = (env: "a" | "b") => {
  const dir = `${L.baseDir(env)}/userdata/logs`;
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => fs.readFileSync(`${f.parentPath}/${f.name}`, "latin1"))
    .join("\n");
};
await attack(
  "gateway and Node logs never contain a token, private key, topic, code or SDP",
  "no matches",
  async () => {
    await sleep(500);
    if (L.CONTROL) fs.appendFileSync(`${L.H}/servers/server-b.log`, `planted ${D1.pins.mailbox}\n`);
    const logs =
      fs.readFileSync(`${L.H}/servers/server-a.log`, "utf8") +
      fs.readFileSync(`${L.H}/servers/server-b.log`, "utf8") +
      nodeLogs("a") +
      nodeLogs("b");
    const secrets = new Set<string>([
      fs.readFileSync(`${L.H}/ntfy/token-a.txt`, "utf8").trim(),
      fs.readFileSync(`${L.H}/ntfy/token-b.txt`, "utf8").trim(),
    ]);
    for (const e of L.proxy.publishes) if (e.topic.length >= 22) secrets.add(e.topic.slice(-22));
    for (const env of ["a", "b"] as const) {
      const { keys } = L.readState(env);
      secrets.add(keys.sig.d).add(keys.kem.d);
    }
    for (const l of minted) {
      const f = L.parseLink(l);
      secrets.add(f.token);
      secrets.add(f.mb.slice(-22));
    }
    for (const p of [D1, D2, D3, D4, D5, DB]) secrets.add(p.pins.mailbox.slice(-22));
    const hits = [...secrets].filter((s) => logs.includes(s));
    const sdp = ["a=fingerprint", "a=ice-ufrag", "a=candidate", "candidate:"].filter((s) =>
      logs.includes(s),
    );
    return {
      pass:
        secrets.size > 10 &&
        logs.includes("f10-gateway: paired ") &&
        hits.length === 0 &&
        sdp.length === 0,
      observed: `${secrets.size} secrets checked; hits=${hits.length}; SDP markers=${sdp.join(",") || "none"}; log bytes=${logs.length}`,
    };
  },
);

// ------------------------------------------------------------------- end
await attack("honest reconnect at the end", "works", async () => {
  const d = await L.prodDial(D1, "dev-1");
  if (process.env.DIAG) {
    const d2 = await L.prodDial(D1, "dev-1");
    const d3 = await L.prodDial(D2, "dev-2");
    console.log("DIAG second D1:", d2.ok ? "ok" : err(d2), "| D2:", d3.ok ? "ok" : err(d3));
  }
  return { pass: d.ok, observed: d.ok ? `ok ${d.ms} ms` : `${err(d)} after ${d.ms} ms` };
});
const sizes = new Map<string, number[]>();
for (const e of L.proxy.publishes) {
  const k = `${e.actor.startsWith("env") ? "env" : "client"} ${e.kind}`;
  sizes.set(k, [...(sizes.get(k) ?? []), e.body.length]);
}
measurements.push(
  `body sizes (max over run, guard 4,079 B): ${[...sizes].map(([k, v]) => `${k} ≤${Math.max(...v.filter((x) => x <= 4079))}`).join(", ")}`,
);
const env429 = L.proxy.publishes.filter(
  (e) => e.actor.startsWith("env") && e.status === 429,
).length;
measurements.push(
  `environment publishes throttled by ntfy (429) over the whole run: ${env429}; env subscribe statuses: ${JSON.stringify(Object.entries(L.proxy.subscribeStatuses.filter((s) => s.actor.startsWith("env")).reduce((a: any, s) => ((a[s.status] = (a[s.status] ?? 0) + 1), a), {})))}`,
);
fs.appendFileSync(
  OUT,
  `\n# measurements\n${measurements.map((m) => `# ${m}`).join("\n")}\n# failures: ${failures}\n`,
);
console.log(measurements.join("\n"));
console.log(`failures: ${failures}`);
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxyServer.close();
proxyServer.closeAllConnections?.();
void D;
process.exit(failures ? 1 : 0);
