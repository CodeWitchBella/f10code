// HTTP over the "http" data channel against a real gateway with Node behind it.
// TARGET=dev: a dev build, dialed through the hostile ntfy proxy. TARGET=packaged: a packaged server
// with its full fence, dialed over its parent fd (packaged.ts). Honest traffic uses the production executor; hostile traffic raw frames.
// One line per row in $RUN/results-http.txt: name | expected | observed | verdict.
import fs from "node:fs";
import * as L from "../common/lib.ts";
import * as T from "./lib.ts";
import * as Packaged from "./packaged.ts";
import net from "node:net";
import os from "node:os";
const PACKAGED = process.env.TARGET === "packaged";
/** Independent groups of rows, each in its own world (run.sh runs them side by side). */
const part = (name: string) => (process.env.PART ?? name) === name;
const { F } = T;
const { sleep } = L;

const OUT = `${L.H}/results-http.txt`;
const DETAIL = `${L.H}/results-http-detail.log`;
fs.writeFileSync(
  OUT,
  `# HTTP channel suite — ${new Date().toISOString()}\n# target: ${PACKAGED ? `packaged ${Packaged.DIR}` : `dev`}\n# name | expected | observed | verdict\n`,
);
fs.writeFileSync(DETAIL, "");
const detail = (...a: unknown[]) =>
  fs.appendFileSync(
    DETAIL,
    a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n",
  );
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : undefined;
let failures = 0;
const measurements: string[] = [];
type R = { pass: boolean | "NOT RUN"; observed: string };
async function row(name: string, expected: string, fn: () => Promise<R>) {
  if (ONLY && !ONLY.test(name)) return;
  let r: R;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, observed: `harness error: ${L.describeError(e)}` };
    detail(name, String((e as any)?.stack ?? e));
  }
  const verdict = r.pass === "NOT RUN" ? "NOT RUN" : r.pass ? "PASS" : "FAIL";
  if (verdict === "FAIL") failures++;
  const line = `${name} | ${expected} | ${r.observed} | ${verdict}`;
  fs.appendFileSync(OUT, line + "\n");
  console.log(line);
}
const nodeA = () => L.nodePidOf("a")!;
const pids = () => `${L.pidOf("a")}/${L.nodePidOf("a")}`;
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

// ------------------------------------------------------------------- setup
const proxyServer = PACKAGED ? undefined : await L.startProxy();
if (PACKAGED) await Packaged.start();
const pairDevice = async (actor: string) => {
  const link = L.mintLink("a", ["--ttl", "45m"]);
  if (!PACKAGED && !(await L.subscribed("a")))
    throw new Error("gateway a did not subscribe to its new link");
  const o = await L.prodPair(link, actor);
  if (!o.ok) throw new Error(`pairing ${actor} failed: ${L.describeError(o.error)}`);
  return o.value as L.Pairing;
};
const D1 = await pairDevice("http-dev-1");
const D2 = await pairDevice("http-dev-2");
const D3 = await pairDevice("http-dev-3");
/** The bundle this Node serves: the package's own, or this checkout's build. */
const DIST = PACKAGED ? `${Packaged.DIR}/client/assets` : `${L.W}/apps/web/dist/assets`;
const bigAsset = (() => {
  const dir = DIST;
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\w[\w.-]*$/.test(f))
    .map((f) => ({ f, size: fs.statSync(`${dir}/${f}`).size }));
  files.sort((a, b) => b.size - a.size);
  return files[0]!;
})();
const midAsset = (() => {
  const dir = DIST;
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.js$/.test(f))
    .map((f) => ({ f, size: fs.statSync(`${dir}/${f}`).size }))
    .filter((x) => x.size > 600_000 && x.size < 4_000_000);
  return files[0]!;
})();
const sessionOf = (label: string) => L.sessionOf("a", label);
const direct = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${L.PORTS.a}${path}`, init);

/** The TCP ports Node itself listens on, in its own network namespace; pasta's mirrors of host ports are not Node's. */
const nodePorts = () => {
  const held = new Set(
    fs.readdirSync(`/proc/${nodeA()}/fd`).map((fd) => {
      try {
        return fs.readlinkSync(`/proc/${nodeA()}/fd/${fd}`);
      } catch {
        return "";
      }
    }),
  );
  return ["tcp", "tcp6"].flatMap((file) =>
    fs
      .readFileSync(`/proc/${nodeA()}/net/${file}`, "utf8")
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f[3] === "0A" && held.has(`socket:[${f[9]}]`))
      .map((f) => parseInt(f[1]!.split(":")[1]!, 16)),
  );
};
/** A host service on loopback that Node did not start. pasta notices new host listeners within seconds. */
const HOST_PORT = L.PORTS.base + 15;
const hostService = net
  .createServer((c) => c.on("error", () => undefined).resume())
  .listen(HOST_PORT, "127.0.0.1");
const tunnel = async (c: T.Conn, stream: () => number, port: number, until = 0) => {
  for (const t = Date.now(); ; await sleep(300)) {
    const s = stream();
    const r = await T.rawRequest(
      c,
      s,
      { m: "GET", p: `/api/preview/tunnel?port=${port}`, ws: true },
      undefined,
      12_000,
    );
    if (r.status === 101 || Date.now() - t >= until) return { ...r, stream: s };
  }
};

// ------------------------------------------------------------------- A: honest traffic (production executor)
let A: T.Conn, Rw: T.Conn;
if (part("ab")) {
  await row(
    "A1 honest GET /api/auth/session over the http channel (executor)",
    "200; session is the device's own",
    async () => {
      A = await T.connect(D1, "http-dev-1");
      const res: Response = await A.exec.request({ method: "GET", path: "/api/auth/session" });
      const body = await res.text();
      detail("A1 session", body.slice(0, 400));
      const j = JSON.parse(body);
      const own = j.sessionId === sessionOf("http-dev-1");
      return {
        pass: res.status === 200 && own,
        observed: `${res.status}; body ${body.length} B; sessionId is the device's: ${own}; set-cookie: ${res.headers.get("set-cookie") ?? "none"}`,
      };
    },
  );
  await row(
    "A2 large download over the channel (web bundle asset, credit flow)",
    "200; bytes match the file; channel stays open",
    async () => {
      const t = Date.now();
      const res: Response = await A.exec.request({ method: "GET", path: `/assets/${bigAsset.f}` });
      const buf = Buffer.from(await res.arrayBuffer());
      const want = fs.readFileSync(`${DIST}/${bigAsset.f}`);
      const secs = (Date.now() - t) / 1000;
      measurements.push(
        `A2 download ${bigAsset.size} B in ${secs.toFixed(2)} s = ${(bigAsset.size / 1048576 / secs).toFixed(1)} MiB/s`,
      );
      return {
        pass: res.status === 200 && buf.equals(want) && T.open(A),
        observed: `${res.status}; ${buf.length}/${want.length} B, equal=${buf.equals(want)}; ${(bigAsset.size / 1048576 / secs).toFixed(1)} MiB/s`,
      };
    },
  );
  await row(
    "A3 Range request over the channel (static bundle asset)",
    "same status as direct HTTP; 206 slice exact when served",
    async () => {
      const res: Response = await A.exec.request({
        method: "GET",
        path: `/assets/${bigAsset.f}`,
        headers: [["range", "bytes=1000-1999"]],
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const want = fs.readFileSync(`${DIST}/${bigAsset.f}`).subarray(1000, 2000);
      if (PACKAGED)
        return {
          pass:
            res.status === 206
              ? buf.equals(want)
              : res.status === 200 && buf.length === bigAsset.size,
          observed: `channel ${res.status} (${buf.length} B, content-range ${res.headers.get("content-range")}); no direct HTTP to compare with`,
        };
      const d = await direct(`/assets/${bigAsset.f}`, { headers: { range: "bytes=1000-1999" } });
      await d.arrayBuffer();
      // The channel must forward Range; whether the static handler honours it is the route's business.
      const same = d.status === res.status;
      return {
        pass: same && (res.status !== 206 || buf.equals(want)),
        observed: `channel ${res.status} (${buf.length} B, content-range ${res.headers.get("content-range")}); direct HTTP ${d.status} — ${same ? "same as direct" : "DIFFERS from direct"}`,
      };
    },
  );
  await row("A4 32 concurrent downloads through one executor", "all 200 and intact", async () => {
    const want = fs.readFileSync(`${DIST}/${midAsset.f}`);
    const rs = await Promise.all(
      Array.from({ length: 32 }, () =>
        A.exec
          .request({ method: "GET", path: `/assets/${midAsset.f}` })
          .then(async (r: Response) => ({
            s: r.status,
            ok: Buffer.from(await r.arrayBuffer()).equals(want),
          })),
      ),
    );
    const good = rs.filter((r) => r.s === 200 && r.ok).length;
    return { pass: good === 32, observed: `${good}/32 intact (${midAsset.size} B each)` };
  });
  await row(
    "A5 upload body to an allowlisted POST route (server answers without reading all)",
    "server answers; client stops; channel stays open",
    async () => {
      const body = new Uint8Array(4 * 1024 * 1024);
      const res: Response = await A.exec.request({
        method: "POST",
        path: "/api/attachments/upload/not-a-token",
        headers: [["content-type", "application/octet-stream"]],
        body,
      });
      const text = await res.text();
      const after: Response = await A.exec.request({ method: "GET", path: "/api/auth/session" });
      await after.text();
      return {
        pass: res.status >= 400 && res.status < 500 && after.status === 200 && T.open(A),
        observed: `${res.status} ${text.slice(0, 60)}; next request ${after.status}; channel ${A.http.readyState}`,
      };
    },
  );

  // ------------------------------------------------------------------- B: allowlist, credentials, smuggling (raw frames)
  Rw = await T.connect(D2, "http-dev-2", { executor: false });
  let sid = 1;
  const next = () => (sid += 2);
  await row("B1 credential-minting and non-allowlisted routes", "404 for every one", async () => {
    const paths = [
      "/api/auth/browser-session",
      "/api/auth/websocket-ticket",
      "/api/auth/websocket-ticket/x",
      "/oauth/token",
      "/oauth/authorize",
      "/mcp",
      "/.well-known/t3/environment",
      "/ws",
      "/",
      "/index.html",
      "/api/environment",
      "/api/auth/pairing-links",
      "/api/voice/cloud/openrouter/callback",
      "/f10-sw.js",
      "/api/otlp/v1/traces",
    ];
    const out: string[] = [];
    for (const p of paths) {
      const r = await T.rawRequest(Rw, next(), {
        m: p.includes("token") || p.includes("browser") ? "POST" : "GET",
        p,
      });
      out.push(`${p}=${r.status ?? r.reset}`);
    }
    return { pass: out.every((x) => x.endsWith("=404")) && T.open(Rw), observed: out.join(" ") };
  });
  await row("B2 path smuggling into a refused route", "404 for every form", async () => {
    const paths = [
      "//api/auth/browser-session",
      "/api/assets/..%2f..%2fauth/browser-session",
      "/api/assets%2f..%2fauth/browser-session",
      "/api/assets/..%5c..%5cauth%5cbrowser-session",
      "/api/assets/../auth/browser-session",
      "/api/assets/%2e%2e/auth/browser-session",
      "/API/AUTH/BROWSER-SESSION",
      "/api/auth/browser-session;x",
      "/api/auth/browser-session/",
      "/api/voice/cloud/openrouter/callback/",
      "/API/VOICE/CLOUD/OPENROUTER/CALLBACK",
      "/api/voice/cloud/openrouter/callback;a",
      "/api/voice/cloud/openrouter/%63allback",
      "/api/orchestration/../../oauth/token",
      "/api/projects/%2e%2e%2f%2e%2e%2foauth",
      "/assets/../api/auth/browser-session",
      "/assets/x/../../oauth/token",
      "/api/voice//cloud/openrouter/callback",
      "/api/voice/cloud//openrouter/callback",
      "/api/voice/cloud/openrouter%2fcallback",
      "/api/voice/cloud/openrouter%5ccallback",
    ];
    const out: string[] = [];
    for (const p of paths) {
      const r = await T.rawRequest(Rw, next(), { m: "GET", p });
      out.push(`${p}=${r.status ?? r.reset ?? (r.open ? "none" : "closed")}`);
    }
    // Anything else means a route saw it: the callback answers 400 without its parameters.
    const bad = out.filter((x) => !x.endsWith("=404"));
    return {
      pass: bad.length === 0 && T.open(Rw),
      observed: bad.length
        ? `REACHED: ${bad.join(" ")}`
        : out.map((x) => x.split("=")[1]).join(","),
    };
  });
  await row(
    "B3 protocol-relative / foreign-origin path in the head",
    "404; never another origin",
    async () => {
      const out: string[] = [];
      for (const p of [
        "//evil.example/api/auth/session",
        "//127.0.0.1:" + L.PORTS.b + "/api/auth/session",
        "/\\evil.example/api/auth/session",
      ]) {
        const r = await T.rawRequest(Rw, next(), { m: "GET", p });
        out.push(`${p}=${r.status ?? r.reset}`);
      }
      return {
        pass: out.every((x) => /=(404|refused|protocol)$/.test(x)),
        observed: out.join(" "),
      };
    },
  );
  await row(
    "B4 ambient credentials in the head are stripped (another session's bearer, cookie, DPoP, XFF)",
    "session is still the device's own",
    async () => {
      // dev: a bearer Node really accepts over its loopback port. The fenced Node takes none, so there
      // it is device 1's session id, which must not be taken for a credential either.
      const bearer = PACKAGED
        ? sessionOf("http-dev-1")!
        : L.nodeCli("a", [
            "auth",
            "session",
            "issue",
            "--token-only",
            "--ttl",
            "30m",
            "--label",
            "http-admin",
          ]).trim();
      const other = PACKAGED
        ? bearer
        : JSON.parse(
            await direct("/api/auth/session", {
              headers: { authorization: `Bearer ${bearer}` },
            }).then((x) => x.text()),
          ).sessionId;
      const r = await T.rawRequest(Rw, next(), {
        m: "GET",
        p: "/api/auth/session?wsTicket=x&dpop=y",
        h: [
          ["authorization", `Bearer ${bearer}`],
          ["cookie", "t3_session=forged"],
          ["dpop", "forged"],
          ["x-forwarded-for", "1.2.3.4"],
          ["forwarded", "for=1.2.3.4"],
          ["host", "evil.example"],
          ["x-real-ip", "1.2.3.4"],
        ],
      });
      // Control: the session the bearer itself gets, as if the header had been honoured.
      const seen = L.CONTROL ? other : JSON.parse(r.body.toString() || "{}").sessionId;
      const own = seen === sessionOf("http-dev-2");
      return {
        pass: r.status === 200 && typeof other === "string" && own && seen !== other,
        observed: `${r.status}; the device's own session=${own}; the bearer's session=${seen === other}${PACKAGED ? "" : ` (bearer valid on direct HTTP=${typeof other === "string"})`}`,
      };
    },
  );
  await row(
    "B5 response never carries set-cookie or hop-by-hop headers",
    "absent on every response seen",
    async () => {
      const r = await T.rawRequest(Rw, next(), {
        m: "GET",
        p: `/assets/${midAsset.f}`,
        h: [
          ["connection", "keep-alive, upgrade"],
          ["te", "trailers"],
        ],
      });
      const names = r.headers.map(([n]) => n.toLowerCase());
      const bad = names.filter((n) =>
        ["set-cookie", "connection", "keep-alive", "transfer-encoding", "upgrade"].includes(n),
      );
      const allBad = Rw.frames
        .filter((f: any) => f.type === "res")
        .flatMap((f: any) => f.head.h.map(([n]: any) => n.toLowerCase()))
        .filter((n: string) =>
          ["set-cookie", "set-cookie2", "connection", "transfer-encoding"].includes(n),
        );
      return {
        pass: bad.length === 0 && allBad.length === 0,
        observed: `${r.status}; headers ${names.join(",")}; forbidden over all ${Rw.frames.filter((f) => f.type === "res").length} RES: ${allBad.length}`,
      };
    },
  );
  await row(
    "B6 forbidden methods (CONNECT, TRACE) and lowercase method",
    "4xx or channel close on schema violation; no 2xx",
    async () => {
      const c = await T.rawRequest(Rw, next(), { m: "CONNECT", p: "/api/auth/session" });
      const t = await T.rawRequest(Rw, next(), { m: "TRACE", p: "/api/auth/session" });
      const ok = (r: any) => r.status === undefined || r.status >= 400;
      return {
        pass: ok(c) && ok(t) && T.open(Rw),
        observed: `CONNECT=${c.status ?? c.reset} TRACE=${t.status ?? t.reset}; channel ${Rw.http.readyState}`,
      };
    },
  );
  await row(
    "B7 header injection: upgrade/connection on a plain request to the tunnel",
    "not upgraded (no 101)",
    async () => {
      // Never ended: an END cancels an upgrade, which hid one here.
      const r = await T.rawRequest(Rw, next(), {
        m: "GET",
        hold: true,
        p: `/api/preview/tunnel?port=${L.PORTS.ntfy}`,
        h: [
          ["upgrade", "websocket"],
          ["connection", "Upgrade"],
          ["sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="],
          ["sec-websocket-version", "13"],
        ],
      });
      return { pass: r.status !== 101, observed: `${r.status ?? r.reset}` };
    },
  );
  // Only a dev server has a port; row F shows a packaged one has none.
  if (!PACKAGED)
    await row(
      "B8 preview tunnel to Node's own listen port over the channel",
      "refused as its own port (403 + marker), no 101",
      async () => {
        const port = L.CONTROL ? HOST_PORT : nodePorts()[0];
        if (!port) return { pass: false, observed: "Node's port not found" };
        const r = await tunnel(Rw, next, port, L.CONTROL ? 10_000 : 0);
        const marked = r.headers.some(([n]) => n.toLowerCase() === "x-t3-tunnel-port-refused");
        return {
          pass: r.status !== 101 && marked,
          observed: `${r.status ?? r.reset}, own-port marker=${marked}`,
        };
      },
    );
  await row(
    "B9 preview tunnel to another host service on loopback",
    "recorded: reachable by design (the fence's pasta forwards host loopback ports, -T auto)",
    async () => {
      const r = await tunnel(Rw, next, L.CONTROL ? HOST_PORT + 1 : HOST_PORT, 10_000);
      if (r.status === 101) T.send(Rw, F.encodeEnd(r.stream, F.encodeWsClose(1000)));
      return { pass: r.status === 101, observed: `${r.status ?? r.reset}` };
    },
  );
  await row(
    "B10 a device with every scope asks Node for a pairing credential over the channel",
    "404 on each route; nothing usable minted, no new link",
    async () => {
      const links = L.devices("a").pairingLinks.length;
      const out: string[] = [];
      let minted = false;
      for (const [p, body] of [
        ["/api/auth/pairing-token", "{}"],
        ["/api/auth/pairing-links", "{}"],
        ["/api/auth/websocket-ticket", "{}"],
        ["/api/auth/browser-session", "{}"],
        ["/oauth/token", "grant_type=x"],
      ] as const) {
        const r = await T.rawRequest(
          Rw,
          next(),
          { m: "POST", p, h: [["content-type", "application/json"]] },
          new TextEncoder().encode(body),
        );
        minted ||= /"(credential|token|access_token|ticket)"/.test(r.body.toString());
        out.push(`${p}=${r.status ?? r.reset}`);
      }
      if (L.CONTROL) L.mintLink("a"); // stands in for a route that minted one
      const after = L.devices("a").pairingLinks.length;
      const get = await T.rawRequest(Rw, next(), { m: "GET", p: "/api/auth/session" });
      return {
        pass:
          out.every((x) => x.endsWith("=404")) && !minted && after === links && get.status === 200,
        observed: `${out.join(" ")}; credential in a body=${minted}; open links ${links}→${after}; the same channel's session route ${get.status}`,
      };
    },
  );
  await row(
    "B11 static app catch-all over the channel (GET on POST-only and unknown allowlisted paths)",
    "404, never index.html",
    async () => {
      const a = await T.rawRequest(Rw, next(), { m: "GET", p: "/api/auth/clients/revoke-others" });
      const b = await T.rawRequest(Rw, next(), {
        m: "GET",
        p: "/api/orchestration/does-not-exist",
      });
      const html = [a, b].some((r) => /<html/i.test(r.body.toString()));
      return {
        pass: a.status === 404 && (b.status ?? 0) >= 400 && !html,
        observed: `GET revoke-others=${a.status}; unknown=${b.status}; html=${html}`,
      };
    },
  );
}

// ------------------------------------------------------------------- C: framing violations
const fresh = async (actor: string, pairing = D2) => T.connect(pairing, actor, { executor: false });
const closesChannel = async (
  name: string,
  expected: string,
  poison: (c: T.Conn) => void,
  actor: string,
) =>
  row(name, expected, async () => {
    const c = await fresh(actor);
    const ok = await T.rawRequest(c, 1, { m: "GET", p: "/api/auth/session" });
    poison(c);
    const closed = await T.waitFor(() => !T.open(c), 5000);
    c.close();
    return {
      pass: ok.status === 200 && closed,
      observed: `before: ${ok.status}; channel ${closed ? "closed" : "still open"}`,
    };
  });
if (part("c")) {
  await closesChannel(
    "C1 text message on the http channel",
    "channel closes",
    (c) => T.send(c, "hello"),
    "http-c1",
  );
  await closesChannel(
    "C2 unknown frame type (9)",
    "channel closes",
    (c) => T.send(c, new Uint8Array([9, 0, 0, 0, 3, 1, 2])),
    "http-c2",
  );
  await closesChannel(
    "C3 non-increasing REQ id (reuse 1)",
    "channel closes",
    (c) => T.send(c, F.encodeRequest(1, { m: "GET", p: "/api/auth/session", h: [] } as any)),
    "http-c3",
  );
  await closesChannel(
    "C5 DATA for a stream never opened (999)",
    "channel closes",
    (c) => T.send(c, F.encodeData(999, new Uint8Array(10))),
    "http-c5",
  );
  await closesChannel(
    "C7 lowercase method (schema violation)",
    "channel closes",
    (c) => T.send(c, F.encodeRequest(3, { m: "get", p: "/api/auth/session", h: [] } as any)),
    "http-c7",
  );
  await row(
    "C8 REQ head over 16 KiB (MAX_REQUEST_HEAD_BYTES)",
    "refused (reset or channel close); no route reached",
    async () => {
      const c = await fresh("http-c8");
      const r = await T.rawRequest(
        c,
        1,
        { m: "GET", p: "/api/auth/session", h: [["x-t3-pad", "a".repeat(20_000)]] },
        undefined,
        3000,
      );
      c.close();
      return {
        pass: r.status === undefined,
        observed: `status=${r.status ?? "-"} reset=${r.reset ?? "-"} channel ${r.open ? "open" : "closed"}`,
      };
    },
  );
  const resetCase = (
    name: string,
    expected: string,
    actor: string,
    go: (c: T.Conn) => Promise<string | undefined>,
  ) =>
    row(name, expected, async () => {
      const c = await fresh(actor);
      const code = await go(c);
      const still = await T.rawRequest(c, 101, { m: "GET", p: "/api/auth/session" });
      c.close();
      return {
        pass: code === "protocol" && still.status === 200,
        observed: `reset=${code ?? "none"}; channel ${still.status === 200 ? "serves the next request" : "broken " + (still.status ?? still.reset)}`,
      };
    });
  await resetCase(
    "C9 DATA past credit (upload > 256 KiB with no CREDIT)",
    "stream reset protocol; channel survives",
    "http-c9",
    async (c) => {
      // A route that neither reads a body nor finishes (an uncredited download), so only the
      // server's own credit accounting can stop the excess: 5 × 64 KiB > INITIAL_CREDIT.
      T.send(c, F.encodeRequest(3, { m: "GET", p: `/assets/${bigAsset.f}`, h: [] } as any)); // stays open: no END, no credit
      const chunk = new Uint8Array(F.MAX_DATA_BYTES);
      for (let i = 0; i < 5; i++) T.send(c, F.encodeData(3, chunk));
      await T.waitFor(() => !!T.resetOf(c, 3), 5000);
      return T.resetOf(c, 3)?.code;
    },
  );
  await resetCase(
    "C11 content-length mismatch (declares 10, sends 20)",
    "stream reset protocol; channel survives",
    "http-c11",
    async (c) => {
      T.send(
        c,
        F.encodeRequest(1, {
          m: "POST",
          p: "/api/auth/clients/revoke",
          h: [
            ["content-type", "application/json"],
            ["content-length", "10"],
          ],
        } as any),
      );
      T.send(c, F.encodeData(1, new Uint8Array(20)));
      T.send(c, F.encodeEnd(1));
      await T.waitFor(() => !!T.resetOf(c, 1) || !!T.resOf(c, 1), 3000);
      return T.resetOf(c, 1)?.code ?? (T.resOf(c, 1) ? `res ${T.resOf(c, 1).head.s}` : undefined);
    },
  );

  // On a stream that is open: on one never opened, or already ended, the C5 rule (or "ignored") answers
  // first and the rule each row names is never reached.
  const openStalled = (c: T.Conn, stream: number) => {
    T.send(c, F.encodeRequest(stream, { m: "GET", p: `/assets/${bigAsset.f}`, h: [] } as any));
    T.send(c, F.encodeEnd(stream)); // the download stays open: no credit beyond the initial window
  };
  await closesChannel(
    "C4b client sends a RES frame on an open stream",
    "channel closes",
    (c) => {
      openStalled(c, 3);
      setTimeout(() => T.send(c, F.encodeResponse(3, { s: 200, h: [] })), 300);
    },
    "http-c4b",
  );
  await closesChannel(
    "C6b frame over 64 KiB on an open upload stream",
    "channel closes",
    (c) => {
      T.send(
        c,
        F.encodeRequest(3, {
          m: "POST",
          p: "/api/attachments/upload/x",
          h: [
            ["content-type", "application/octet-stream"],
            ["content-length", "1000000"],
          ],
        } as any),
      );
      setTimeout(() => T.send(c, F.encodeData(3, new Uint8Array(70_000))), 300);
    },
    "http-c6b",
  );
  await resetCase(
    "C10b DATA after END on a stream that is still open (stalled download)",
    "stream reset protocol; channel survives",
    "http-c10b",
    async (c) => {
      openStalled(c, 3);
      await T.waitFor(() => !!T.resOf(c, 3), 3000);
      T.send(c, F.encodeData(3, new Uint8Array(5)));
      await T.waitFor(() => !!T.resetOf(c, 3), 2000);
      return T.resetOf(c, 3)?.code;
    },
  );
}

// ------------------------------------------------------------------- D: limits and resources
if (part("de")) {
  // Runs beside the rows below on its own connection: it is 60 s of waiting.
  const slowStall = row(
    "D4 slow upload stall: POST bodies that stop with credit open (3 real routes) for 75 s",
    "the first two are reset with timeout after 55–70 s (60 s rule), the third ends; channel survives",
    async () => {
      if (process.env.SKIP_SLOW) return { pass: "NOT RUN", observed: "SKIP_SLOW set" };
      const c = await fresh("http-d4", D1);
      const routes = [
        ["/api/auth/clients/revoke", "application/json", '{"sessionId":"'],
        ["/api/projects/mutate", "application/json", '{"label":"'],
        ["/api/voice/cloud/transcribe", "application/octet-stream", "RIFF"],
      ] as const;
      routes.forEach(([p, ct, start], i) => {
        T.send(
          c,
          F.encodeRequest(1 + 2 * i, {
            m: "POST",
            p,
            h: [
              ["content-type", ct],
              ["content-length", "100000"],
            ],
          } as any),
        );
        T.send(c, F.encodeData(1 + 2 * i, new TextEncoder().encode(start)));
        if (L.CONTROL) T.send(c, F.encodeEnd(1 + 2 * i)); // the body ends: nothing stalls
      });
      const t = Date.now();
      const end = (i: number) =>
        T.resetOf(c, 1 + 2 * i)?.code ??
        (T.resOf(c, 1 + 2 * i) ? `res ${T.resOf(c, 1 + 2 * i).head.s}` : undefined);
      const at: Array<number | undefined> = [];
      await T.waitFor(() => {
        routes.forEach((_, i) => {
          if (end(i) && at[i] === undefined) at[i] = Math.round((Date.now() - t) / 1000);
        });
        return routes.every((_, i) => end(i));
      }, 75_000);
      const credit = routes.map(
        (_, i) => T.framesOf(c, 1 + 2 * i).filter((f) => f.type === "credit").length,
      );
      const out = routes.map(
        ([p], i) =>
          `${p}: ${end(i) ?? "still open"}${at[i] !== undefined ? ` @${at[i]}s` : ""} (credit frames ${credit[i]})`,
      );
      const open = T.open(c);
      c.close();
      const stalled = [0, 1].every((i) => end(i) === "timeout" && at[i]! >= 55 && at[i]! <= 70);
      return {
        pass: stalled && !!end(2) && open,
        observed: `${out.join("; ")}; channel ${open ? "open" : "closed"}`,
      };
    },
  );
  await row(
    "D1 stream cap: 128 stalled downloads, then a 129th",
    "129th reset refused; channel survives; slots free after RESET",
    async () => {
      const c = await fresh("http-d1", D3);
      for (let i = 0; i < 128; i++)
        (T.send(
          c,
          F.encodeRequest(1 + 2 * i, { m: "GET", p: `/assets/${bigAsset.f}`, h: [] } as any),
        ),
          T.send(c, F.encodeEnd(1 + 2 * i)));
      await T.waitFor(() => c.frames.filter((f) => f.type === "res").length >= 128, 15000);
      const s129 = 1 + 2 * 128;
      T.send(c, F.encodeRequest(s129, { m: "GET", p: "/api/auth/session", h: [] } as any));
      T.send(c, F.encodeEnd(s129));
      await T.waitFor(() => !!T.resetOf(c, s129) || !!T.resOf(c, s129), 5000);
      const r129 =
        T.resetOf(c, s129)?.code ?? (T.resOf(c, s129) ? `res ${T.resOf(c, s129).head.s}` : "none");
      const rss = L.rssMb(nodeA());
      for (let i = 0; i < 128; i++) T.send(c, F.encodeReset(1 + 2 * i, "cancel"));
      await sleep(500);
      const after = await T.rawRequest(c, s129 + 2, { m: "GET", p: "/api/auth/session" });
      c.close();
      measurements.push(`D1 128 stalled 23 MB downloads: Node RSS ${rss.toFixed(0)} MiB`);
      return {
        pass: r129 === "refused" && after.status === 200,
        observed: `RES for ${c.frames.filter((f) => f.type === "res").length - 1} of 128; 129th=${r129}; after RESET of all: ${after.status}; RSS ${rss.toFixed(0)} MiB`,
      };
    },
  );
  await row(
    "D2 request churn: 3000 open+reset in a burst",
    "server stays bounded and responsive",
    async () => {
      const c = await fresh("http-d2", D3);
      const pid = nodeA();
      const rss0 = L.rssMb(pid);
      const t = Date.now();
      let s = 1;
      for (let i = 0; i < 3000; i++) {
        T.send(c, F.encodeRequest(s, { m: "GET", p: `/assets/${midAsset.f}`, h: [] } as any));
        T.send(c, F.encodeEnd(s));
        T.send(c, F.encodeReset(s, "cancel"));
        s += 2;
        if (i % 100 === 0) await sleep(5);
      }
      await sleep(2000);
      const after = await T.rawRequest(c, s, { m: "GET", p: "/api/auth/session" });
      const rss1 = L.rssMb(pid);
      c.close();
      measurements.push(
        `D2 churn: RSS ${rss0.toFixed(0)}→${rss1.toFixed(0)} MiB in ${((Date.now() - t) / 1000).toFixed(1)} s`,
      );
      return {
        pass: after.status === 200 && rss1 - rss0 < 300,
        observed: `after burst: ${after.status ?? after.reset} (channel ${after.open ? "open" : "closed"}); RSS ${rss0.toFixed(0)}→${rss1.toFixed(0)} MiB`,
      };
    },
  );
  await row(
    "D3 unread response: download never credited beyond the initial window",
    "server stops at the window; RSS bounded",
    async () => {
      const c = await fresh("http-d3", D3);
      T.send(c, F.encodeRequest(1, { m: "GET", p: `/assets/${bigAsset.f}`, h: [] } as any));
      T.send(c, F.encodeEnd(1));
      await sleep(3000);
      const got = T.framesOf(c, 1)
        .filter((f) => f.type === "data")
        .reduce((n, f: any) => n + f.data.length, 0);
      c.close();
      return {
        pass: got <= F.INITIAL_CREDIT,
        observed: `received ${got} B of ${bigAsset.size} (window ${F.INITIAL_CREDIT})`,
      };
    },
  );
  await row(
    "D5 WebSocket message over 1 MiB from the client (MAX_WS_MESSAGE_BYTES)",
    "stream reset (protocol/too_large); channel survives",
    async () => {
      const c = await fresh("http-d5", D3);
      let next = -1;
      const up = await tunnel(c, () => (next += 2), HOST_PORT, 10_000);
      if (up.status !== 101) {
        c.close();
        return { pass: false, observed: `the tunnel answered ${up.status ?? up.reset}` };
      }
      const w = up.stream;
      const chunk = new Uint8Array(F.MAX_DATA_BYTES - 1);
      let sent = 0;
      while (sent < (L.CONTROL ? 0.5 : 1.3) * 1024 * 1024 && !T.resetOf(c, w)) {
        T.send(c, F.encodeWsData(w, false, true, chunk));
        sent += chunk.length;
        await sleep(2);
      }
      await T.waitFor(() => !!T.resetOf(c, w), 3000);
      const code = T.resetOf(c, w)?.code;
      const still = await T.rawRequest(c, w + 2, { m: "GET", p: "/api/auth/session" });
      c.close();
      return {
        pass: (code === "too_large" || code === "protocol") && still.status === 200,
        observed: `sent ${sent} B in one message; reset=${code ?? "none"}; next request ${still.status}`,
      };
    },
  );
  await row(
    "D6 DATA of exactly MAX_DATA_BYTES (65,531) and max frame 64 KiB",
    "accepted; channel survives",
    async () => {
      const c = await fresh("http-d6", D3);
      T.send(
        c,
        F.encodeRequest(1, {
          m: "POST",
          p: "/api/attachments/upload/x",
          h: [
            ["content-type", "application/octet-stream"],
            ["content-length", String(F.MAX_DATA_BYTES)],
          ],
        } as any),
      );
      T.send(c, F.encodeData(1, new Uint8Array(F.MAX_DATA_BYTES)));
      T.send(c, F.encodeEnd(1));
      await T.waitFor(() => !!T.resOf(c, 1) || !!T.resetOf(c, 1), 5000);
      const r = T.resOf(c, 1)?.head.s ?? T.resetOf(c, 1)?.code;
      const still = T.open(c);
      c.close();
      return {
        pass: still && r !== "protocol",
        observed: `${r}; channel ${still ? "open" : "closed"}`,
      };
    },
  );

  await slowStall;

  // ------------------------------------------------------------------- E: lifecycle
  await row(
    "E1 client closes only the http channel",
    "rpc channel closes too (reconnect path) or stays; server keeps serving new dials",
    async () => {
      const c = await fresh("http-e1", D3);
      c.http.close();
      await sleep(2000);
      const rpc = c.peer.channel.readyState;
      c.close();
      const d = await T.connect(D3, "http-e1b");
      const r: Response = await d.exec.request({ method: "GET", path: "/api/auth/session" });
      await r.text();
      d.close();
      return {
        pass: r.status === 200,
        observed: `rpc after http close: ${rpc}; next dial request ${r.status}`,
      };
    },
  );
  await row(
    "E2 extra data channels (labels http, x) beyond rpc+http",
    "never answered, f10-auth requests on them neither; gateway and Node unaffected",
    async () => {
      const c = await fresh("http-e2", D3);
      const pids0 = pids();
      const extra = [
        c.peer.pc.createDataChannel("http"),
        c.peer.pc.createDataChannel("x"),
        ...Array.from({ length: 20 }, (_, i) => c.peer.pc.createDataChannel(`spam${i}`)),
      ];
      let answered = 0;
      for (const d of extra as any[]) d.onMessage.subscribe(() => answered++);
      await sleep(1500);
      // A label taken for f10-auth would answer this.
      for (const d of extra as any[])
        if (d.readyState === "open")
          d.send(JSON.stringify({ v: 1, id: 1, op: "settings.get", args: {} }));
      await sleep(1000);
      const real = (await L.authRequest(c.peer, "settings.get")).ok;
      const states = extra.map((d: any) => d.readyState);
      const still = await T.rawRequest(c, 1, { m: "GET", p: "/api/auth/session" });
      c.close();
      return {
        pass: still.status === 200 && pids() === pids0 && answered === 0 && real,
        observed: `answers ${answered}; the same request on f10-auth ok=${real}; extra channel states ${[...new Set(states)].join(",")}; original http ${still.status}; gateway and Node PIDs same=${pids() === pids0}`,
      };
    },
  );
  await row(
    "E3 revoke while http requests are in flight",
    "both channels close; no 200 after `f10-gateway revoke`",
    async () => {
      const c = await T.connect(D2, "http-dev-2");
      const before: Response = await c.exec.request({ method: "GET", path: "/api/auth/session" });
      await before.text();
      const id = sessionOf("http-dev-2")!;
      const pending = c.exec.request({ method: "GET", path: `/assets/${bigAsset.f}` }).then(
        async (r: Response) => {
          try {
            await r.arrayBuffer();
            return `${r.status} complete`;
          } catch (e: any) {
            return `${r.status} body aborted`;
          }
        },
        (e: any) => `rejected ${String(e?.message ?? e).slice(0, 40)}`,
      );
      const t = Date.now();
      if (!L.CONTROL) L.revoke("a", id);
      const after = await c.exec.request({ method: "GET", path: "/api/auth/session" }).then(
        (r: Response) => r.status,
        () => "rejected",
      );
      await T.waitFor(() => !T.open(c) && c.peer.channel.readyState !== "open", 10_000);
      const p = await Promise.race([pending, sleep(5000).then(() => "pending")]);
      c.close();
      return {
        pass: before.status === 200 && after !== 200 && !T.open(c),
        observed: `request before the revoke: ${before.status}; request right after: ${after}; in-flight download: ${p}; http ${c.http.readyState}, rpc ${c.peer.channel.readyState} after ${Date.now() - t} ms`,
      };
    },
  );
}

// ------------------------------------------------------------------- F: no way to Node but the channel
await row(
  "F Node's HTTP port, tried from the host (loopback, ::1, every host address)",
  PACKAGED ? "Node has no TCP listener" : "control: the dev gateway leaves it on 127.0.0.1",
  async () => {
    const ports = nodePorts(),
      port = ports[0];
    if (PACKAGED)
      return {
        pass: ports.length === 0,
        observed: `Node's own TCP listeners: ${ports.length || "none"}`,
      };
    if (!port) return { pass: false, observed: "Node's port not found" };
    const hosts = [
      "127.0.0.1",
      "::1",
      ...Object.values(os.networkInterfaces())
        .flat()
        .filter((a) => a && !a.internal && !a.address.startsWith("fe80"))
        .map((a) => a!.address),
    ];
    const reached: string[] = [];
    for (const h of hosts) if (await tcp(h, port)) reached.push(h);
    return {
      pass: reached.includes("127.0.0.1"),
      observed: `tried Node's port on ${hosts.length} host addresses, reached ${reached.length ? reached.map((h) => (h === "127.0.0.1" || h === "::1" ? h : "<host address>")).join(",") : "none"}`,
    };
  },
);

// ------------------------------------------------------------------- end
await row("Z honest request at the end (new device dial)", "works", async () => {
  const c = await T.connect(D1, "http-dev-1");
  const r: Response = await c.exec.request({ method: "GET", path: "/api/auth/session" });
  await r.text();
  c.close();
  return { pass: r.status === 200, observed: `${r.status}` };
});
fs.appendFileSync(
  OUT,
  `\n# measurements\n${measurements.map((m) => `# ${m}`).join("\n")}\n# failures: ${failures}\n`,
);
console.log(measurements.join("\n"));
console.log(`failures: ${failures}`);
try {
  A!.close();
  Rw!.close();
} catch {}
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
hostService.close();
proxyServer?.close();
proxyServer?.closeAllConnections?.();
await Packaged.stop();
process.exit(failures ? 1 : 0);
