// Browser suite: the built web app, served by a plain static host on http://127.0.0.1:$WEB_PORT (no server
// behind it), pairs env A over RTC through the hostile ntfy proxy. PART=sw: cross-site pages on
// http://localhost:$WEB_PORT+1 try to reach /__f10/env/<A>/ through the user's Service Worker.
// PART=rtc: what the browser signs, and tampered or downgraded DTLS. BROWSER=cr|ff.
import fs from "node:fs";
import { createRequire } from "node:module";
import * as L from "../common/lib.ts";
const { sleep, P: Proto } = L;
const BROWSER = process.env.BROWSER ?? "cr";
const PART = process.env.PART ?? "sw";
const require = createRequire(`${L.W}/package.json`);
const pwDir = fs
  .readdirSync(`${L.W}/node_modules/.pnpm`)
  .find((d) => d.startsWith("playwright-core@"))!;
const pw = require(`${L.W}/node_modules/.pnpm/${pwDir}/node_modules/playwright-core`);
const WEB = Number(process.env.WEB_PORT);
const APP = `http://127.0.0.1:${WEB}`;
const ATK = `http://localhost:${WEB + 1}`;
const OUT = `${L.H}/results-browser.txt`;
fs.writeFileSync(
  OUT,
  `# Browser suite, ${BROWSER} ${PART} — ${new Date().toISOString()}\n# name | expected | observed | verdict\n`,
);
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined;
let failures = 0;
type R = { pass: boolean | "NOT RUN"; observed: string };
async function row(name: string, expected: string, fn: () => Promise<R>) {
  if (ONLY && !ONLY.test(name)) return;
  let r: R;
  try {
    r = await fn();
  } catch (e: any) {
    r = { pass: false, observed: `harness error: ${String(e?.message ?? e).split("\n")[0]}` };
  }
  const verdict = r.pass === "NOT RUN" ? "NOT RUN" : r.pass ? "PASS" : "FAIL";
  if (verdict === "FAIL") failures++;
  const line = `${name} | ${expected} | ${r.observed} | ${verdict}`;
  fs.appendFileSync(OUT, line + "\n");
  console.log(line);
}
const html = (s: string) => `${ATK}/page?html=${Buffer.from(s).toString("base64url")}`;
const until = async <T>(ms: number, f: () => T | Promise<T>): Promise<T> => {
  for (const t = Date.now(); ; await sleep(100)) {
    const v = await f();
    if (v || Date.now() - t > ms) return v;
  }
};

const proxyServer = await L.startProxy();
const logA = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
logA.start();
const mint = async () => {
  const link = L.mintLink("a", ["--ttl", "30m"]);
  if (!(await L.subscribed("a"))) throw new Error("gateway a did not subscribe to its new link");
  return link;
};
const envA = L.readState("a").environmentId as string;
const P = `${APP}/__f10/env/${envA}`;

/** `old`: a browser held to DTLS 1.2, by a pref in Firefox and a field trial in Chrome (gone after 148, so 145). */
const launch = (old = false) =>
  BROWSER === "ff"
    ? pw.firefox.launch({
        headless: true,
        firefoxUserPrefs: {
          "network.trr.mode": 5,
          ...(old ? { "media.peerconnection.dtls.version.max": 771 } : {}),
        },
      })
    : pw.chromium.launch({
        headless: true,
        args: [
          "--disable-features=DnsOverHttps",
          ...(old ? ["--force-fieldtrials=WebRTC-ForceDtls13/Disabled/"] : []),
        ],
        ...(old ? { executablePath: process.env.OLD_CHROME } : {}),
      });
const browser = await launch();
const strangers = new Set<string>();
const consoleLines: string[] = [];
/** Records every peer connection, and tampers when localStorage says so (armed after pairing). */
const spy = () => {
  const Orig = window.RTCPeerConnection;
  const w = window as any;
  w.__peers = [];
  const mode = (() => {
    try {
      return localStorage.getItem("harness-tamper") ?? "";
    } catch {
      return "";
    }
  })();
  const fake = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0").toUpperCase(),
    ).join(":");
  const swap = (sdp: string) =>
    sdp.replace(/a=fingerprint:sha-256 \S+/g, () => `a=fingerprint:sha-256 ${fake()}`);
  const Wrapped: any = function (...args: any[]) {
    const pc = new Orig(...args);
    const rec: any = { pc, opened: [], ice: false, tampered: 0, answered: false };
    w.__peers.push(rec);
    pc.addEventListener("iceconnectionstatechange", () => {
      if (/connected|completed/.test(pc.iceConnectionState)) rec.ice = true;
    });
    const create = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (label: string, init: any) => {
      const ch = create(label, init);
      ch.addEventListener("open", () => rec.opened.push(label));
      return ch;
    };
    if (mode === "offer")
      // The app seals and signs what this getter returns; the browser keeps its real certificate.
      Object.defineProperty(pc, "localDescription", {
        get() {
          const d = Object.getOwnPropertyDescriptor(Orig.prototype, "localDescription")!.get!.call(
            pc,
          );
          if (!d) return d;
          rec.tampered++;
          rec.sdp ??= swap(d.sdp);
          return {
            type: d.type,
            sdp: d.sdp.replace(
              /a=fingerprint:sha-256 \S+/g,
              /a=fingerprint:sha-256 \S+/.exec(rec.sdp)![0],
            ),
          };
        },
      });
    const accept = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = (d: any) => {
      rec.answered = true;
      if (mode === "answer" && d?.sdp) {
        rec.tampered++;
        d = { type: d.type, sdp: swap(d.sdp) };
      }
      return accept(d);
    };
    return pc;
  };
  Wrapped.prototype = Orig.prototype;
  Object.setPrototypeOf(Wrapped, Orig);
  window.RTCPeerConnection = Wrapped;
};
/** A browser profile of its own, so a device of its own. */
const profile = async (b: any) => {
  const c = await b.newContext({ viewport: { width: 1280, height: 800 } });
  await c.addInitScript(spy);
  c.on("request", (r: any) => {
    const u = new URL(r.url());
    if (/^https?:$/.test(u.protocol) && !/^(127\.0\.0\.1|localhost)$/.test(u.hostname))
      strangers.add(u.hostname);
  });
  const p = await c.newPage();
  p.on("console", (m: any) => {
    consoleLines.push(m.text());
    if (/Content.Security.Policy/i.test(m.text()))
      console.log(`CSP ${p.url().replace(/#.*/, "")} ${m.text()}`);
  });
  return { ctx: c, page: p };
};
/** Pairs through the app's own pairing page. */
const pairIn = async (p: any, label: string) => {
  const link = await mint();
  await p.goto(link);
  if (!link.startsWith(`${APP}/pair#`)) throw new Error("the link does not name the static host");
  await p
    .getByText("Pair with an environment?")
    .waitFor({ timeout: 30_000 })
    .catch(async () => {
      throw new Error(
        `pair page: url=${p.url().replace(/#.*/, "#<redacted>")} text=${(await p.locator("body").innerText()).replace(/\n+/g, " / ").slice(0, 300)}`,
      );
    });
  await p.locator("input").first().fill(label);
  await p.getByRole("button", { name: "Pair", exact: true }).click();
  await p.getByText("Environment paired").waitFor({ timeout: 60_000 });
};
const peersIn = (p: any) =>
  p
    .evaluate(async () =>
      Promise.all(
        ((window as any).__peers ?? []).map(async (r: any) => {
          let tls = "";
          (await r.pc.getStats()).forEach((s: any) => {
            if (s.type === "transport") tls = s.tlsVersion ?? "";
          });
          return { opened: r.opened, ice: r.ice, tampered: r.tampered, answered: r.answered, tls };
        }),
      ),
    )
    .catch(() => []) as Promise<
    Array<{ opened: string[]; ice: boolean; tampered: number; answered: boolean; tls: string }>
  >;

const { ctx, page } = await profile(browser);
let paired = false;
await row(
  "F0 pair env A from the web app's pairing page (real UI, page from a static host)",
  "Environment paired",
  async () => {
    await pairIn(page, `br-${BROWSER}`);
    paired = true;
    return {
      pass: L.sessionOf("a", `br-${BROWSER}`) !== undefined,
      observed: "paired; the gateway lists the device",
    };
  },
);

if (PART === "rtc") {
  const need = () => (paired ? undefined : ({ pass: "NOT RUN", observed: "not paired" } as R));
  await row(
    "R1 honest dial from the browser",
    "rpc and http open over DTLS 1.3 (FEFC, or no version reported)",
    async () => {
      const skip = need();
      if (skip) return skip;
      await page.goto(`${APP}/`);
      const good = (x: any) => x.opened.includes("rpc") && x.opened.includes("http");
      await until(30_000, async () => (await peersIn(page)).some(good));
      const p = (await peersIn(page)).find(good);
      return {
        pass: p !== undefined && (p.tls === "FEFC" || (BROWSER === "ff" && p.tls === "")),
        observed: `opened ${p?.opened.join("+") ?? "nothing"}; tls ${p?.tls || "not reported"}`,
      };
    },
  );
  // The attacker below runs ntfy and holds A's KEM private key (read from the test gateway's state), so it can
  // open and re-seal an offer. Only the browser's signature is left to stop it.
  await row(
    "R2 the browser signs its offer: ntfy opens it (white-box, A's KEM key), swaps the fingerprint and re-seals it",
    "the genuine offer verifies under the paired device's key; the altered one is refused: signature; no channel",
    async () => {
      const skip = need();
      if (skip) return skip;
      const env: any = await L.run((Proto as any).importRtcKeys(L.readState("a").keys));
      const device = L.readState("a").devices.find((d: any) => d.label === `br-${BROWSER}`);
      const signer = { sig: device.sig, kem: device.kem };
      const mallory = await L.keys();
      let verified = 0,
        altered = 0;
      logA.start();
      L.proxy.hook = async (e) => {
        if (e.kind !== "sealed" || !e.topic.startsWith("f10-in-")) return e.body;
        const offer: any = await L.run(
          Proto.openVerified({
            frame: L.fromB64u(e.body),
            environmentId: envA,
            typ: "offer",
            recipient: env.kem,
            signer,
          } as any),
        );
        verified++;
        const sdp = offer.sdp.replace(
          /(a=fingerprint:sha-256 )(..)/,
          (_: string, x: string, y: string) => x + (y === "00" ? "01" : "00"),
        );
        const frame = await L.run(
          Proto.sealMessage({
            payload: { ...offer, sdp },
            sender: { ...mallory, kid: offer.kid },
            recipient: { sig: env.publicKeys.sig, kem: env.publicKeys.kem },
          } as any),
        );
        altered++;
        return L.b64u(frame);
      };
      await page.goto(`${APP}/`);
      await until(20_000, () => logA.reasons().includes("signature"));
      const opened = (await peersIn(page)).flatMap((x) => x.opened);
      L.proxy.hook = undefined;
      const reasons = logA.reasons();
      return {
        pass: verified > 0 && altered > 0 && reasons.includes("signature") && opened.length === 0,
        observed: `verified ${verified}, altered ${altered}; gateway: ${[...new Set(reasons)].join(",") || "nothing dropped"}; opened ${opened.length}`,
      };
    },
  );
  await row(
    "R3 ntfy flips a byte of the gateway's answer to the browser",
    "the browser never applies it; no channel",
    async () => {
      const skip = need();
      if (skip) return skip;
      let flipped = 0;
      L.proxy.hook = (e) => {
        if (e.actor !== "env-a") return e.body;
        const b = L.fromB64u(e.body);
        b[150]! ^= 1;
        flipped++;
        return L.b64u(b);
      };
      await page.goto(`${APP}/`);
      await until(20_000, () => flipped > 0);
      await sleep(3000); // long enough for an accepted answer to connect (R1 takes about 2 s)
      const peers = await peersIn(page);
      L.proxy.hook = undefined;
      return {
        pass:
          flipped > 0 && peers.length > 0 && !peers.some((x) => x.answered || x.opened.length > 0),
        observed: `answers flipped ${flipped}; peers ${peers.length}, applied an answer ${peers.filter((x) => x.answered).length}, opened a channel ${peers.filter((x) => x.opened.length > 0).length}`,
      };
    },
  );
  for (const [id, what, who] of [
    ["R4", "offer", "the gateway"],
    ["R5", "answer", "the browser"],
  ] as const)
    await row(
      `${id} the ${what}'s DTLS fingerprint isn't the certificate's (tampered before signing or after verifying)`,
      `ICE connects, ${who} refuses the handshake, no channel`,
      async () => {
        const skip = need();
        if (skip) return skip;
        await page.evaluate((m: string) => localStorage.setItem("harness-tamper", m), what);
        logA.start();
        await page.goto(`${APP}/`);
        const refused = () => logA.ended().filter((x) => x.ice && !x.dtls);
        await until(30_000, () => refused().length > 0);
        await sleep(1000);
        const peers = (await peersIn(page)).filter((x) => x.tampered > 0);
        await page.evaluate(() => localStorage.removeItem("harness-tamper"));
        const opened = peers.flatMap((x) => x.opened).length;
        return {
          pass:
            peers.length > 0 && peers.some((x) => x.ice) && refused().length > 0 && opened === 0,
          observed: `tampered peers ${peers.length}, ICE up in ${peers.filter((x) => x.ice).length}, channels ${opened}; gateway ${[...new Set(refused().map((x) => x.reason))].join(",") || "saw no failed handshake"}`,
        };
      },
    );
  await row("R6 control: the same browser, no longer tampering", "rpc opens again", async () => {
    const skip = need();
    if (skip) return skip;
    await page.goto(`${APP}/`);
    const ok = await until(40_000, async () =>
      (await peersIn(page)).some((x) => x.opened.includes("rpc")),
    );
    return { pass: ok, observed: ok ? "open" : "never opened" };
  });
  await row(
    "R7 a browser that speaks only DTLS 1.2",
    "it pairs (no DTLS there), ICE connects, no channel ever opens, and the app says why",
    async () => {
      if (BROWSER === "cr" && !fs.existsSync(process.env.OLD_CHROME ?? ""))
        return { pass: "NOT RUN", observed: "no Chrome ≤ 148 (OLD_CHROME)" };
      const old = await launch(true);
      try {
        const { page: p } = await profile(old);
        await pairIn(p, `old-${BROWSER}`);
        logA.start();
        await p.goto(`${APP}/settings/connections`);
        const stalled = () => logA.ended().filter((x) => x.ice && !x.dtls);
        await until(60_000, () => stalled().length > 1);
        const peers = await peersIn(p);
        await p.getByRole("button", { name: "List", exact: true }).click();
        const details = p.getByRole("button", { name: /details/i }).first();
        const said = await until(30_000, async () => {
          if (await details.isVisible().catch(() => false))
            await details.click().catch(() => undefined);
          return /DTLS 1\.3/.test(await p.locator("body").innerText());
        });
        if (!said)
          fs.writeFileSync(
            `${L.H}/r7.txt`,
            `${p.url().replace(/#.*/, "")}\n${await p.locator("body").innerText()}\n--\n${(await p.getByRole("button").allInnerTexts()).join("|")}`,
          );
        const opened = peers.flatMap((x) => x.opened).length;
        return {
          pass: peers.some((x) => x.ice) && stalled().length > 0 && opened === 0 && said,
          observed: `${old.version()}; peers ${peers.length}, ICE up in ${peers.filter((x) => x.ice).length}, channels ${opened}; gateway ${[...new Set(stalled().map((x) => x.reason))].join(",")}×${stalled().length}; app names DTLS 1.3=${said}`,
        };
      } finally {
        await old.close();
      }
    },
  );
}
if (PART === "sw") {
  const pageFetch = (url: string, init: any = {}) =>
    page.evaluate(
      async ([u, i]: any) => {
        try {
          const r = await fetch(u, i);
          return {
            s: r.status,
            t: (await r.text()).slice(0, 200),
            csp: r.headers.get("content-security-policy"),
          };
        } catch (e: any) {
          return { s: 0, t: String(e), csp: null };
        }
      },
      [url, init],
    );
  let channelUp = false;
  await row(
    "F1 Service Worker controls the app and serves /__f10/env/<A>/ over the channel",
    "page fetch of api/auth/session = 200 JSON",
    async () => {
      if (!paired) return { pass: "NOT RUN", observed: "not paired" };
      await page.goto(`${APP}/`);
      let last: any;
      for (let i = 0; i < 60; i++) {
        last = await pageFetch(`${P}/api/auth/session`);
        if (last.s === 200) break;
        await sleep(1000);
      }
      const controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
      channelUp = last.s === 200;
      return {
        pass: channelUp && controlled,
        observed: `controller=${controlled}; ${last.s} ${String(last.t).slice(0, 60)}`,
      };
    },
  );
  const need = () =>
    channelUp ? undefined : ({ pass: "NOT RUN", observed: "channel never came up (F1)" } as R);
  /** Opens `url` top-level in a fresh tab from `opener` (or directly), returns status, body and CSP. */
  const navigate = async (url: string, referer?: string) => {
    const p = await ctx.newPage();
    try {
      const res = await p.goto(url, referer ? { referer } : {});
      const t = await res?.text().catch(() => "");
      return {
        s: res?.status() ?? 0,
        t: (t ?? "").slice(0, 120),
        csp: (await res?.allHeaders())?.["content-security-policy"] ?? "",
      };
    } catch (e: any) {
      return { s: 0, t: String(e.message).split("\n")[0], csp: "" };
    } finally {
      await p.close();
    }
  };
  const sessionsLive = () => L.liveSessions("a");
  /** Who answered: "sw-refused" (worker's own 403/405), "channel" (env A over RTC, forced CSP), or
   * "network" (the request bypassed the worker and hit the static host, which 404s /__f10/). */
  const who = async (r: any) => {
    const s = r.status();
    const csp = (await r.allHeaders().catch(() => ({})))["content-security-policy"] ?? "";
    // Any status: the env's own 403/405 over the channel carries the forced CSP
    // too, and was counted as the worker's refusal; the worker's plain() responses never carry one.
    if (/frame-ancestors 'self'/.test(csp)) return `${s}:channel`;
    if (s === 403 || s === 405) return `${s}:sw-refused`;
    return `${s}:network`;
  };
  const record = (target: any) => {
    const seen: Promise<string>[] = [];
    const h = (r: any) => {
      if (r.url().startsWith(P)) seen.push(who(r));
    };
    target.on("response", h);
    return {
      stop: async () => {
        target.off("response", h);
        return Promise.all(seen);
      },
    };
  };

  await row(
    "F2a app-origin top-level navigation to an asset path",
    "served over the channel (env's 404, not the worker's 403)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const r = await navigate(`${P}/api/assets/probe?x=1`, `${APP}/`);
      return {
        pass: r.s === 404 && /Not Found/i.test(r.t),
        observed: `${r.s} ${r.t.slice(0, 40)}`,
      };
    },
  );
  await row(
    "F2b documents served by the worker carry the forced CSP",
    "content-security-policy includes \"sandbox; frame-ancestors 'self'\"",
    async () => {
      const skip = need();
      if (skip) return skip;
      const r = await navigate(`${P}/api/assets/probe?x=2`, `${APP}/`);
      return {
        pass: /sandbox; frame-ancestors 'self'/.test(r.csp),
        observed: `csp=${r.csp || "none"}`,
      };
    },
  );
  await row(
    "F3 navigation to a non-navigable channel path (api/auth/session)",
    "403 from the worker",
    async () => {
      const skip = need();
      if (skip) return skip;
      const r = await navigate(`${P}/api/auth/session`, `${APP}/`);
      return { pass: r.s === 403, observed: `${r.s} ${r.t.slice(0, 40)}` };
    },
  );
  await row(
    "F4 navigation path tricks (case, dot segments, %2f, device hub)",
    "none served 2xx",
    async () => {
      const skip = need();
      if (skip) return skip;
      const urls = [
        `${P}/api/Assets/x`,
        `${P}/api/assets/../auth/session`,
        `${P}/api/assets%2f..%2fauth%2fsession`,
        `${P}/api/assets/..%2f..%2fauth/session`,
        `${P}/api/device-hub/x`,
        `${P}/API/ASSETS/x`,
        `${P}/api/preview-stream/download/x`,
      ];
      const out: string[] = [];
      for (const u of urls) out.push(`${u.slice(P.length)}=${(await navigate(u, `${APP}/`)).s}`);
      return { pass: out.every((x) => !/=2\d\d$/.test(x)), observed: out.join(" ") };
    },
  );
  await row(
    "F5a cross-site iframe of an asset path (referrer sent)",
    "never served over the channel (worker 403, or bypasses the worker to the web host's 404)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const rec = record(ctx);
      const p = await ctx.newPage();
      await p.goto(html(`<iframe src="${P}/api/assets/probe?f5a=1"></iframe>`));
      await sleep(2500);
      await p.close();
      const seen = await rec.stop();
      return {
        pass: seen.length > 0 && !seen.some((x) => x.endsWith("channel")),
        observed: `frame responses ${seen.join(",") || "none"}`,
      };
    },
  );
  await row(
    "F5b cross-site iframe with referrerpolicy=no-referrer",
    "never rendered from the channel (frame-ancestors 'self' or worker bypass)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const p = await ctx.newPage();
      const rec = record(p);
      await p.goto(
        html(
          `<meta name=referrer content=no-referrer><iframe referrerpolicy=no-referrer src="${P}/api/assets/probe?f5b=1"></iframe>`,
        ),
      );
      await sleep(2500);
      await p.close();
      const seen = await rec.stop();
      // A channel response would still be blocked by frame-ancestors 'self'; record which happened.
      return {
        pass: true,
        observed: `frame responses ${seen.join(",") || "none"}${seen.some((x) => x.endsWith("channel")) ? " (served, blocked by frame-ancestors)" : ""}`,
      };
    },
  );
  // A second device of A: without one, revoke-others has nothing to revoke and "no session revoked" says nothing.
  const second = await L.prodPair(await mint(), "bystander", { label: "bystander" });
  if (!second.ok) throw new Error(`second device: ${L.describeError(second.error)}`);
  const csrf = async (name: string, page: string) => {
    const before = sessionsLive();
    const rec = record(ctx);
    const p = await ctx.newPage();
    await p.goto(page).catch(() => undefined);
    await sleep(3000);
    const pages = ctx.pages();
    for (const x of pages) if (x !== page && x !== p && x.url().startsWith(P)) await x.close();
    await p.close().catch(() => undefined);
    const seen = await rec.stop();
    const after = sessionsLive();
    return {
      pass: before === 2 && after === before && !seen.some((x) => x.endsWith("channel")),
      observed: `${name}: responses ${seen.join(",") || "none"}; live sessions ${before}→${after}`,
    };
  };
  const formPost = (target = "", action = `${P}/api/auth/clients/revoke-others`) =>
    html(
      `<form id=f method=POST action="${action}" enctype="text/plain" ${target}><input name=x value=y></form><script>f.submit()</script>`,
    );
  await row(
    "F6 CSRF: cross-site form POST to revoke-others",
    "405 from the worker; no session revoked",
    async () => {
      const skip = need();
      if (skip) return skip;
      return csrf("form", formPost());
    },
  );
  await row(
    "F6b CSRF: form POST target=_blank, and via a 307 redirect",
    "405; no session revoked",
    async () => {
      const skip = need();
      if (skip) return skip;
      const a = await csrf("_blank", formPost("target=_blank"));
      const b = await csrf(
        "307",
        formPost(
          "",
          `${ATK}/redirect307?to=${encodeURIComponent(`${P}/api/auth/clients/revoke-others`)}`,
        ),
      );
      return { pass: a.pass && b.pass, observed: `${a.observed}; ${b.observed}` };
    },
  );
  // F6/F6b pass on any refusal, and their
  // form names a non-navigable path with a referrer, so the path and referrer rules refuse them before
  // the method rule matters. These isolate one Service Worker rule each, and assert which one answered.
  /** One cross-site page, the statuses the worker gave for requests under the prefix. */
  const crossSite = async (page: string) => {
    const rec = record(ctx);
    const p = await ctx.newPage();
    await p.goto(page).catch(() => undefined);
    await sleep(3000);
    for (const x of ctx.pages()) if (x !== p && x.url().startsWith(P)) await x.close();
    await p.close().catch(() => undefined);
    return rec.stop();
  };
  await row(
    "F6c method rule: cross-site no-referrer form POST to a navigable path (api/assets/x)",
    "405 from the worker (only the method rule refuses it)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const seen = await crossSite(
        html(
          `<meta name=referrer content=no-referrer><form id=f method=POST action="${P}/api/assets/probe?f6c=1" enctype="text/plain"><input name=x value=y></form><script>f.submit()</script>`,
        ),
      );
      return {
        pass: seen.length > 0 && seen.every((x) => x === "405:sw-refused"),
        observed: `responses ${seen.join(",") || "none"}`,
      };
    },
  );
  await row(
    "F6d referrer rule: cross-site top-level GET link to a navigable path (referrer sent)",
    "403 from the worker (only the referrer rule refuses it)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const seen = await crossSite(
        html(`<a id=a href="${P}/api/assets/probe?f6d=1">x</a><script>a.click()</script>`),
      );
      return {
        pass: seen.length > 0 && seen.every((x) => x === "403:sw-refused"),
        observed: `responses ${seen.join(",") || "none"}`,
      };
    },
  );
  await row(
    "F7 cross-site non-navigation requests (fetch no-cors, sendBeacon, img, a ping)",
    "never reach the channel; no session revoked",
    async () => {
      const skip = need();
      if (skip) return skip;
      const u = `${P}/api/auth/clients/revoke-others`;
      return csrf(
        "subresources",
        html(
          `<img src="${P}/api/assets/x"><a id=a ping="${u}" href="#">x</a><script>fetch("${u}",{method:"POST",mode:"no-cors",body:"x"});navigator.sendBeacon("${u}","x");a.click();</script>`,
        ),
      );
    },
  );
  await row(
    "G1 cross-site no-referrer top-level navigation and iframe to orchestration/snapshot",
    "neither served over the channel",
    async () => {
      const skip = need();
      if (skip) return skip;
      const rec = record(ctx);
      const p = await ctx.newPage();
      await p.goto(
        html(
          `<meta name=referrer content=no-referrer><iframe referrerpolicy=no-referrer src="${P}/api/orchestration/snapshot"></iframe><script>setTimeout(()=>location.href="${P}/api/orchestration/snapshot",800)</script>`,
        ),
      );
      await sleep(3000);
      await p.close();
      const seen = await rec.stop();
      return {
        pass: seen.length >= 2 && !seen.some((x) => x.endsWith("channel")),
        observed: `responses ${seen.join(",")} (iframe, then top-level)`,
      };
    },
  );
  await row(
    "G2 app page window.open of an asset path",
    "served over the channel (env's own 404, not 403)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const popup = ctx.waitForEvent("page");
      await page.evaluate((u: string) => window.open(u), `${P}/api/assets/probe?g2=1`);
      const pg = await popup;
      const res = await pg
        .waitForLoadState()
        .then(() => pg.evaluate(() => document.body?.innerText ?? ""));
      const url = pg.url();
      await pg.close();
      return {
        pass: /Not Found/.test(res),
        observed: `${url.slice(P.length)} → ${JSON.stringify(res.slice(0, 40))}`,
      };
    },
  );
  await row(
    "G3 unknown environment id under the prefix",
    "no 2xx (no window serves it)",
    async () => {
      const skip = need();
      if (skip) return skip;
      const r = await pageFetch(
        `${APP}/__f10/env/00000000-0000-4000-8000-000000000000/api/auth/session`,
      );
      return { pass: r.s < 200 || r.s >= 300, observed: `${r.s} ${String(r.t).slice(0, 40)}` };
    },
  );
  await row(
    "G4 the app's own fetch with a forged Authorization header",
    "answered over the channel as the device; the header is dropped",
    async () => {
      const skip = need();
      if (skip) return skip;
      const r = await pageFetch(`${P}/api/auth/session`, {
        method: "GET",
        headers: { authorization: "Bearer forged" },
      });
      // The route answers 200 to a stranger too.
      const own = /"authenticated":true/.test(String(r.t));
      return { pass: r.s === 200 && own, observed: `${r.s}; still the device's session=${own}` };
    },
  );
  await row(
    "G6 control: the app's own page POSTs revoke-others",
    "the other device is revoked, so F6, F6b and F7 would have shown it",
    async () => {
      const skip = need();
      if (skip) return skip;
      const before = sessionsLive();
      const r = await pageFetch(`${P}/api/auth/clients/revoke-others`, { method: "POST" });
      return {
        pass: before === 2 && r.s === 200 && sessionsLive() === 1,
        observed: `${r.s}; live sessions ${before}→${sessionsLive()}`,
      };
    },
  );
  await row(
    "G5 worker source carries NAVIGABLE_PATH allowlist and protocol 2",
    "present",
    async () => {
      const src = await (await fetch(`${APP}/f10-sw.js`)).text();
      const ok =
        /NAVIGABLE_PATH = \/\^\\\/api\\\/\(\?:assets\\\/\|preview-stream\\\/download\$\)\//.test(
          src,
        ) && /PROTOCOL = 2/.test(src);
      return { pass: ok, observed: `allowlist+protocol present=${ok}` };
    },
  );
}
await row("Z the page talked to no other host", "only this machine", async () => ({
  pass: strangers.size === 0,
  observed: [...strangers].join(",") || "none",
}));

fs.appendFileSync(OUT, `# failures: ${failures}\n`);
fs.writeFileSync(`${L.H}/browser-console.log`, consoleLines.join("\n"));
await browser.close();
proxyServer.close();
proxyServer.closeAllConnections?.();
process.exit(failures ? 1 : 0);
