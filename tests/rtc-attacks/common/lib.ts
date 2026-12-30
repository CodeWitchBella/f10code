// Attack harness library: a hostile ntfy proxy (in this process), the PRODUCTION client dialer
// (packages/client-runtime/src/rtc/dialer.ts) on a werift peer (DTLS 1.3), raw attacker clients on
// the production protocol (packages/shared/src/rtc/protocol.ts), and observers of f10-gateway and
// its Node child: the gateway's CLI, its state file (read only), its log and its sockets.
import http from "node:http";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { DataChannelWebSocket, type DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import { parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import * as P from "@t3tools/shared/rtc/protocol";
import { filterCandidates, sdpFingerprints } from "@t3tools/shared/rtc/sdp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { RTCPeerConnection } from "werift";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: run through the suite's run.sh (sources env.sh)`);
  return v;
};
export const W = need("REPO");
export const H = need("RUN");
export const PORTS = {
  ntfy: Number(need("NTFY_PORT")),
  proxy: Number(need("PROXY_PORT")),
  a: Number(need("PORT_A")),
  b: Number(need("PORT_B")),
  stun: Number(need("STUN_PORT")),
  base: Number(need("PORT_BASE")),
};
export const GW = need("F10_GATEWAY_BIN");
const D = await import(`${W}/packages/client-runtime/src/rtc/dialer.ts`);
const AuthMod = await import(`${W}/packages/client-runtime/src/rtc/authClient.ts`);
const PeerMod = await import(`${W}/packages/client-runtime/src/rtc/peer.ts`);
export { D, P };

export const UPSTREAM = { host: "127.0.0.1", port: PORTS.ntfy };
export const PROXY_PORT = PORTS.proxy;
export const NT = `http://127.0.0.1:${PROXY_PORT}`;
export const QUERY = `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}&clientSurface=web`;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const run = <A>(e: Effect.Effect<A, any, any>): Promise<A> => Effect.runPromise(e as any);
export const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
export const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

// ---------------------------------------------------------------- hostile ntfy proxy
/** Empty when the suite runs no ntfy (a release gateway, signaled over the parent fd). */
const tokenOf = (env: string) => {
  const file = `${H}/ntfy/token-${env}.txt`;
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
};
const tokens: Record<string, string> = { a: tokenOf("a"), b: tokenOf("b") };
let ipCounter = 10;
const actorIps = new Map<string, string>();
/** ntfy limits per IP: every actor gets its own forwarded address, as a real TLS proxy would set. */
export const ipOf = (actor: string) => {
  if (actor === "env-a") return "10.1.0.1";
  if (actor === "env-b") return "10.1.0.2";
  let ip = actorIps.get(actor);
  if (!ip)
    actorIps.set(actor, (ip = `10.2.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`));
  return ip;
};
const actorOf = (headers: http.IncomingHttpHeaders) => {
  const auth = headers.authorization ?? "";
  if (auth === "") return (headers["x-harness-actor"] as string | undefined) ?? "anon";
  if (auth === `Bearer ${tokens.a}`) return "env-a";
  if (auth === `Bearer ${tokens.b}`) return "env-b";
  return (headers["x-harness-actor"] as string | undefined) ?? "anon";
};

export interface PublishEvent {
  at: number;
  actor: string;
  topic: string;
  body: string;
  kind: "bundle" | "sealed" | "other";
  status?: number;
  forwarded: "as-is" | "modified" | "dropped";
}
export type PublishHook = (e: PublishEvent) => string | null | Promise<string | null>;
export const proxy = {
  hook: undefined as PublishHook | undefined,
  /** Rewrites/extends subscription lines delivered to a stream (topic list, actor). */
  publishes: [] as PublishEvent[],
  streams: new Set<{ topics: string[]; actor: string; res: http.ServerResponse }>(),
  subscribeStatuses: [] as Array<{ actor: string; topics: number; status: number }>,
  bytesIn: 0,
};
export const kindOf = (body: string): PublishEvent["kind"] => {
  const b = Buffer.from(body, "base64url");
  return b[0] === 0 ? "bundle" : b[0] === 1 ? "sealed" : "other";
};
const readBody = (req: http.IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

/** Publishes straight to the real ntfy as `actor` (attacker or anyone else). */
export const upstreamPublish = (
  topic: string,
  body: string | Buffer,
  actor = "attacker",
  extra: Record<string, string> = {},
) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        ...UPSTREAM,
        method: "POST",
        path: `/${topic}`,
        headers: {
          cache: "no",
          firebase: "no",
          "x-forwarded-for": ipOf(actor),
          "content-length": Buffer.byteLength(body),
          ...extra,
        },
      },
      (res) => readBody(res).then((b) => resolve({ status: res.statusCode!, body: b.toString() })),
    );
    req.on("error", reject);
    req.end(body);
  });

/** Writes a fabricated ntfy line into every live stream that reads `topic`, as a hostile ntfy can. */
export const inject = (topic: string, message: string, raw?: string) => {
  let n = 0;
  for (const s of proxy.streams) {
    if (!s.topics.includes(topic)) continue;
    s.res.write(
      (raw ??
        JSON.stringify({
          id: P.randomId(9),
          time: Math.floor(Date.now() / 1000),
          event: "message",
          topic,
          message,
        })) + "\n",
    );
    n++;
  }
  return n;
};
export const streamsFor = (pred: (s: { topics: string[]; actor: string }) => boolean) =>
  [...proxy.streams].filter(pred);

export const startProxy = () =>
  new Promise<http.Server>((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, "http://x");
        const actor = actorOf(req.headers);
        const { host: _h, "content-length": _l, "x-harness-actor": _a, ...headers } = req.headers;
        headers["x-forwarded-for"] = ipOf(actor);
        const m = /^\/([^/]+)(\/json)?$/.exec(url.pathname);
        if (m && !m[2] && (req.method === "POST" || req.method === "PUT")) {
          const body = (await readBody(req)).toString();
          proxy.bytesIn += body.length;
          const event: PublishEvent = {
            at: Date.now(),
            actor,
            topic: m[1]!,
            body,
            kind: kindOf(body),
            forwarded: "as-is",
          };
          proxy.publishes.push(event);
          let out: string | null = body;
          if (proxy.hook) out = await proxy.hook(event);
          if (out === null) {
            event.forwarded = "dropped";
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ id: "dropped", event: "message" }));
          }
          if (out !== body) event.forwarded = "modified";
          const up = http.request(
            {
              ...UPSTREAM,
              method: req.method,
              path: req.url,
              headers: { ...headers, "content-length": Buffer.byteLength(out) },
            },
            (upRes) => {
              event.status = upRes.statusCode;
              res.writeHead(upRes.statusCode!, upRes.headers);
              upRes.pipe(res);
            },
          );
          up.on("error", () => res.destroy());
          return up.end(out);
        }
        if (m && m[2] && req.method === "GET") {
          const topics = m[1]!.split(",");
          const up = http.request(
            { ...UPSTREAM, method: "GET", path: req.url, headers },
            (upRes) => {
              proxy.subscribeStatuses.push({
                actor,
                topics: topics.length,
                status: upRes.statusCode!,
              });
              res.writeHead(upRes.statusCode!, upRes.headers);
              if (upRes.statusCode !== 200) return upRes.pipe(res);
              const entry = { topics, actor, res };
              proxy.streams.add(entry);
              upRes.on("data", (c) => res.write(c));
              upRes.on("end", () => res.end());
              upRes.on("close", () => res.destroy());
              res.on("close", () => {
                proxy.streams.delete(entry);
                up.destroy();
              });
            },
          );
          up.on("error", () => res.destroy());
          return up.end();
        }
        const up = http.request(
          { ...UPSTREAM, method: req.method, path: req.url, headers },
          (upRes) => {
            res.writeHead(upRes.statusCode!, upRes.headers);
            upRes.pipe(res);
          },
        );
        up.end(await readBody(req));
      } catch (error) {
        res.writeHead(502);
        res.end(String(error));
      }
    });
    server.listen(PROXY_PORT, "127.0.0.1", () => resolve(server));
  });

// ---------------------------------------------------------------- clients
/** Effect's fetch client, tagged with the actor so the proxy gives it its own IP. */
export const httpFor = (actor: string) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (c: any) =>
      HttpClient.mapRequest(c, HttpClientRequest.setHeader("x-harness-actor", actor)),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

export interface PeerOptions {
  /** What a network MITM would make the client apply: a rewritten answer SDP. */
  mutateAnswer?: (sdp: string) => string;
  /** Pretend DTLS presented these certificates (exercises the client's own comparison). */
  fakeCertificates?: () => ReadonlyArray<ArrayBuffer>;
  /** Overrides the ICE servers the production dialer asked for. */
  iceServersOverride?: Array<{ urls: string }>;
  /** DTLS versions the client offers (default: the only one the gateway takes). */
  dtlsVersions?: Array<"1.2" | "1.3">;
}
/** What every werift peer needs for the gateway: DTLS 1.3 only, and 256 KiB messages (it refuses less). */
const peerConfig = (
  iceServers: Array<{ urls: string }>,
  dtlsVersions: Array<"1.2" | "1.3"> = ["1.3"],
) =>
  ({
    iceServers,
    iceUseDefaultStunServer: false,
    dtls: { protocolVersions: dtlsVersions },
    maxMessageSize: 262_144,
    // Sessions signaled over the parent fd use loopback only; ntfy ones must never see it.
    ...(localSignal === undefined ? {} : { iceAdditionalHostAddresses: ["127.0.0.1"] }),
  }) as any;
let localSignal: ReturnType<typeof D.localSignaling> | undefined;
/** From now on every pairing and dial is signaled through `signal` (the gateway's parent fd), not ntfy. */
export const useLocalSignaling = (
  signal: (topic: string, body: string) => Promise<string | null>,
) => {
  localSignal = D.localSignaling(signal);
};
/**
 * CONTROL=1: rows that have a control run it instead: the attack's precondition or the thing the row
 * watches for is taken away, so the row must say FAIL. A PASS there means the row can't fail.
 */
export const CONTROL = process.env.CONTROL === "1";
export const weriftPeers: RTCPeerConnection[] = [];
/** Every config the production dialer passed to RtcPeerFactory.create, in order. */
export const peerConfigs: Array<{ stun?: string | undefined }> = [];
/** Every STUN URL the production dialer asked to save (saveStun). */
export const stunSaves: Array<string | undefined> = [];
/** Every verified answer SDP the production dialer applied. */
export const answerSdps: string[] = [];
export const iceServersOf = (config: { stun?: string | undefined }) =>
  config.stun ? [{ urls: config.stun }] : [];
const wrapChannel = (raw: DataChannelLike, hold: boolean): DataChannelLike => {
  // Same as production's holdMessages (dialer.ts): keep what arrives before a listener attaches.
  let held: unknown[] | undefined = hold ? [] : undefined;
  if (hold) raw.addEventListener("message", (e: unknown) => held?.push(e));
  return {
    get readyState() {
      return raw.readyState;
    },
    get bufferedAmount() {
      return raw.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return raw.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(v) {
      raw.bufferedAmountLowThreshold = v;
    },
    get binaryType() {
      return (raw as any).binaryType;
    },
    set binaryType(v) {
      (raw as any).binaryType = v;
    },
    get label() {
      return (raw as any).label;
    },
    send: (d: any) => raw.send(d),
    close: () => raw.close(),
    addEventListener: (type: any, listener: any) => {
      raw.addEventListener(type, listener);
      if (type !== "message" || held === undefined) return;
      const replay = held;
      held = undefined;
      for (const e of replay) listener(e);
    },
    removeEventListener: (type: any, listener: any) =>
      (raw as any).removeEventListener?.(type, listener),
  } as DataChannelLike;
};
/** The production RtcPeer contract on werift (Node has no W3C RTCPeerConnection). */
export const makeWeriftPeer = (
  opts: PeerOptions = {},
  config: { stun?: string | undefined } = {},
) => {
  const iceServers = opts.iceServersOverride ?? iceServersOf(config);
  const pc = new RTCPeerConnection(peerConfig(iceServers, opts.dtlsVersions));
  weriftPeers.push(pc);
  const raw = pc.createDataChannel("rpc", { ordered: true }) as unknown as DataChannelLike;
  const channel = wrapChannel(raw, true);
  let http: DataChannelLike | undefined;
  raw.addEventListener("open", () => {
    http = wrapChannel(
      pc.createDataChannel("http", { ordered: true }) as unknown as DataChannelLike,
      false,
    );
  });
  let auth: DataChannelLike | undefined;
  const failed: Array<() => void> = [];
  let fired = false;
  pc.connectionStateChange.subscribe((s) => {
    if (fired || (s !== "failed" && s !== "closed")) return;
    fired = true;
    for (const l of failed) l();
  });
  return {
    pc,
    channel,
    httpChannel: () => http,
    authChannel: () => {
      if (auth === undefined && raw.readyState === "open" && pc.connectionState !== "closed")
        auth = wrapChannel(
          pc.createDataChannel("f10-auth", { ordered: true }) as unknown as DataChannelLike,
          true,
        );
      return auth;
    },
    onIceConnected: (l: () => void) => {
      const up = (s: string) => s === "connected" || s === "completed";
      if (up(pc.iceConnectionState)) return l();
      let told = false;
      pc.iceConnectionStateChange.subscribe((s) => {
        if (told || !up(s)) return;
        told = true;
        l();
      });
    },
    dtlsConnected: () => (pc.dtlsTransports[0] as any)?.state === "connected",
    createOffer: async () => {
      await pc.setLocalDescription(await pc.createOffer());
      const t0 = Date.now();
      // The production contract bounds gathering when STUN is set; werift has no bound of its own.
      while (pc.iceGatheringState !== "complete" && Date.now() - t0 < 1500) await sleep(10);
      return pc.localDescription!.sdp;
    },
    acceptAnswer: (sdp: string) => {
      answerSdps.push(sdp);
      return pc.setRemoteDescription({
        type: "answer",
        sdp: opts.mutateAnswer ? opts.mutateAnswer(sdp) : sdp,
      });
    },
    remoteCertificates: () => {
      if (opts.fakeCertificates) return opts.fakeCertificates();
      try {
        const cert = (pc.dtlsTransports[0] as any)?.dtls?.remoteCertificate as Buffer | undefined;
        return cert ? [new Uint8Array(cert).buffer] : [];
      } catch {
        return []; // werift throws before the handshake is done; the dialer fails on "no certificate"
      }
    },
    onFailed: (l: () => void) => failed.push(l),
    path: async () => {
      const pair = (pc as any).iceTransports?.[0]?.connection?.nominated;
      const types = [pair?.localCandidate?.type, pair?.remoteCandidate?.type];
      if (!pair) return undefined;
      return types.includes("srflx") || types.includes("prflx")
        ? ("nat-traversal" as const)
        : ("direct" as const);
    },
    close: () => void pc.close().catch(() => undefined),
  };
};
export const peerLayer = (opts: PeerOptions = {}) =>
  Layer.succeed(
    PeerMod.RtcPeerFactory,
    PeerMod.RtcPeerFactory.of({
      create: (config: any) => (peerConfigs.push(config ?? {}), makeWeriftPeer(opts, config ?? {})),
    }),
  );

export const parseLink = (link: string) => {
  const parsed = parseRtcPairingLink(link);
  if (parsed._tag !== "Valid") throw new Error(`link ${parsed._tag}`);
  return parsed.fragment as {
    token: string;
    env: string;
    sig: string;
    kem: string;
    nt: string;
    mb: string;
  };
};
/** The environment as a client pins it from the link alone (no ntfy round trip). */
export const envOfLink = (link: string) => {
  const parsed = parseRtcPairingLink(link);
  if (parsed._tag !== "Valid") throw new Error(`link ${parsed._tag}`);
  return { env: parsed.fragment.env as string, keys: parsed.keys };
};
/** Rebuilds a link from an edited fragment (for tampered-link attacks). */
export const linkFrom = (fragment: Record<string, string>) =>
  `http://127.0.0.1:${PORTS.base + 20}/pair#${new URLSearchParams(fragment).toString()}`;

export type Outcome = { ok: true; value: any; ms: number } | { ok: false; error: any; ms: number };
const outcome = async <A>(p: Promise<A>): Promise<Outcome> => {
  const t0 = Date.now();
  try {
    return { ok: true, value: await p, ms: Date.now() - t0 };
  } catch (error: any) {
    return { ok: false, error, ms: Date.now() - t0 };
  }
};
export const describeError = (e: any): string => {
  const err =
    e?.cause?.reasons?.find?.((r: any) => r._tag === "Fail")?.error ??
    e?.[Symbol.for("effect/Runner/FiberFailure/Cause")] ??
    e;
  if (err?._tag === "RtcDialError")
    return `RtcDialError ${err.reason}${err.stage ? ` stage=${err.stage}` : ""}${err.rejected !== undefined ? ` rejected=${err.rejected}` : ""}${err.stale ? " stale" : ""}${err.refusal ? ` refusal=${err.refusal}` : ""}`;
  if (err?._tag) return `${err._tag}${err.reason ? ` ${err.reason}` : ""}`;
  return String(err?.message ?? err).slice(0, 160);
};

/** Production pairing: keys pinned from the link, pair-offer (re-sent every 4 s), verified channel. */
export const prodPair = (
  link: string,
  actor: string,
  opts: PeerOptions & { label?: string; fragment?: any } = {},
) =>
  outcome(
    run(
      Effect.gen(function* () {
        const parsed = parseRtcPairingLink(opts.fragment ? linkFrom(opts.fragment) : link);
        if (parsed._tag !== "Valid")
          return yield* Effect.fail({ _tag: "LinkInvalid", reason: parsed._tag });
        const keys = yield* D.generateKeys;
        return yield* D.pair({
          link: parsed,
          keys,
          query: QUERY,
          signaling: localSignal,
          label: opts.label ?? actor,
        });
      }).pipe(Effect.provide(Layer.mergeAll(httpFor(actor), peerLayer(opts)))),
    ),
  );

export type Pairing = { environmentId: string; pins: any; keys: P.RtcKeys };

/** Production reconnect plus one RPC round trip (server.getConfig) over the verified channel. */
export const prodDial = (
  pairing: Pairing,
  actor: string,
  opts: PeerOptions & { rpc?: boolean; keep?: boolean } = {},
) =>
  outcome(
    run(
      Effect.gen(function* () {
        const peer = yield* D.dial({
          signaling: localSignal,
          environmentId: pairing.environmentId,
          pins: pairing.pins,
          keys: pairing.keys,
          query: QUERY,
          saveStun: (stun: string | undefined) =>
            Effect.sync(() => {
              stunSaves.push(stun);
              pairing.pins =
                stun === undefined
                  ? (({ stun: _s, ...rest }) => rest)(pairing.pins)
                  : { ...pairing.pins, stun };
            }),
        });
        if (opts.rpc === false) return { peer };
        const env = yield* rpcGetConfig(peer.channel);
        if (!opts.keep) peer.close();
        return { peer, env };
      }).pipe(Effect.provide(Layer.mergeAll(httpFor(actor), peerLayer(opts)))),
    ),
  );

/** The production "f10-auth" client on a live peer (one per peer: it owns the channel's messages). */
const authClients = new WeakMap<object, any>();
export const authRequest = (peer: any, op: string, args: unknown = {}) => {
  let client = authClients.get(peer);
  if (client === undefined)
    authClients.set(peer, (client = AuthMod.makeRtcAuthChannelClient(peer.authChannel())));
  return outcome(run(client.request(op, args)));
};

export const rpcGetConfig = (dc: DataChannelLike) =>
  Effect.scoped(
    Effect.gen(function* () {
      const ws = new DataChannelWebSocket(dc);
      const protocol = yield* Layer.build(
        Layer.effect(
          RpcClient.Protocol,
          RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.effect(
                Socket.Socket,
                Socket.fromWebSocket(
                  Effect.acquireRelease(
                    Effect.succeed(ws as unknown as globalThis.WebSocket),
                    () => Effect.void,
                  ),
                  { disableReconnects: true } as never,
                ),
              ),
              RpcSerialization.layerJson,
            ),
          ),
        ),
      );
      const client: any = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
      const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
        Effect.timeout(process.env.RPC_TIMEOUT ?? "30 seconds"),
      );
      return config.environment?.environmentId as string;
    }),
  );

// ---------------------------------------------------------------- raw attacker client
export const keys = () => run(P.generateRtcKeys());
/** A legacy 0x00 key-bundle request, as clients before keys-in-link sent. */
export const legacyBundleRequest = (reply: string) =>
  new Uint8Array([0, ...new TextEncoder().encode(JSON.stringify({ reply }))]);

/** A werift offer (optionally kept for a later connect attempt). */
export const rawSdp = async () => {
  const pc = new RTCPeerConnection(peerConfig([]));
  weriftPeers.push(pc);
  const dc = pc.createDataChannel("rpc", { ordered: true });
  await pc.setLocalDescription(await pc.createOffer());
  while (pc.iceGatheringState !== "complete") await sleep(10);
  return { pc, dc, sdp: filterCandidates(pc.localDescription!.sdp, { count: 1000 }) };
};

/**
 * A paired client that completes ICE for real and then never says a word of DTLS, so the gateway's
 * peer stays pending until its own connect timeout. (A peer that never answers ICE proves nothing
 * about that timeout: ICE gives up on it first.) Resolves once ICE is connected.
 */
export const silentPeer = async (
  d: { env: string; to: P.RtcPublicKeys; mb: string; k: P.RtcKeys },
  actor: string,
) => {
  const { pc, sdp } = await rawSdp();
  (pc.dtlsTransports[0] as any).start = () => new Promise(() => {});
  const reply = await replyListener(actor);
  const { frame } = await sealOffer({
    typ: "offer",
    env: d.env,
    to: d.to,
    sender: d.k,
    sdp,
    reply: reply.topic,
  });
  await fetch(`${NT}/${d.mb}`, {
    method: "POST",
    body: b64u(frame),
    headers: { "x-harness-actor": actor, cache: "no" },
  }).then((r) => r.text());
  for (let i = 0; i < 40 && reply.frames.length === 0; i++) await sleep(50);
  reply.close();
  if (reply.frames.length === 0) return { pc, answered: false, ice: false };
  const answer: any = await run(
    P.openVerified({
      frame: reply.frames[0]!,
      environmentId: d.env,
      typ: "answer",
      recipient: (d.k as any).kem,
      signer: d.to,
    } as any),
  );
  pc.setRemoteDescription({ type: "answer", sdp: answer.sdp }).catch(() => undefined);
  const up = () => pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
  for (let i = 0; i < 60 && !up(); i++) await sleep(50);
  return { pc, answered: true, ice: up() };
};

/** Subscribes `actor` to a fresh reply topic (through the proxy) and collects frames. */
export const replyListener = async (actor: string, topic = P.newReplyTopic()) => {
  const frames: Uint8Array[] = [];
  const ac = new AbortController();
  const res = await fetch(`${NT}/${topic}/json`, {
    headers: { "x-harness-actor": actor },
    signal: ac.signal,
  });
  if (res.status !== 200) throw new Error(`reply subscribe ${res.status}`);
  const reader = res.body!.getReader();
  let buf = "";
  let opened!: () => void;
  const open = new Promise<void>((r) => (opened = r));
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const ev = JSON.parse(line);
          if (ev.event === "open") opened();
          if (ev.event === "message") frames.push(fromB64u(ev.message));
        }
      }
    } catch {}
  })();
  await open;
  return { topic, frames, close: () => ac.abort() };
};

export interface RawOfferInput {
  typ: "pair-offer" | "offer";
  env: string;
  to: P.RtcPublicKeys; // environment's KEM public key holder
  sender: P.RtcKeys;
  kid?: string;
  iat?: number;
  nonce?: string;
  sdp?: string;
  reply: string;
  pairingCode?: string;
  query?: string;
  keysInPayload?: P.RtcPublicKeys;
  label?: string;
}
/** Builds a sealed offer like a client would, with any field overridden. */
export const sealOffer = async (i: RawOfferInput) => {
  const base = {
    v: 1 as const,
    env: i.env,
    kid: (i.kid ?? i.sender.kid) as any,
    iat: i.iat ?? Date.now(),
    nonce: i.nonce ?? P.randomId(),
    sdp: i.sdp ?? (await rawSdp()).sdp,
    reply: i.reply as any,
    query: i.query ?? QUERY,
  };
  const payload: any =
    i.typ === "pair-offer"
      ? {
          ...base,
          typ: "pair-offer",
          keys: i.keysInPayload ?? i.sender.publicKeys,
          ...(i.label ? { label: i.label } : {}),
        }
      : { ...base, typ: "offer" };
  // sealMessage refuses a payload whose kid is not the sender's; a forged-kid offer is sealed by
  // the low-level path below with a spoofed sender object.
  const sender = payload.kid === i.sender.kid ? i.sender : { ...i.sender, kid: payload.kid };
  return {
    payload,
    frame: await run(
      P.sealMessage({
        payload,
        sender,
        recipient: i.to as any,
        ...(i.pairingCode !== undefined ? { pairingCode: i.pairingCode } : {}),
      } as any),
    ),
  };
};

export const bytes = (...parts: Array<string | Uint8Array | number[]>) =>
  new Uint8Array(
    Buffer.concat(
      parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p as any))),
    ),
  );
/** A payload as JSON with the sender's own ES384 signature over it, for frames that are never sealed. */
export const signed = async (payload: any, sender: P.RtcKeys) => {
  const json = JSON.stringify(payload);
  const dir = payload.typ.endsWith("answer") ? "e2c" : "c2e";
  const over = bytes(`f10-rtc/v1\0${payload.env}\0${payload.typ}\0${dir}`, [0], json);
  const key = (sender as any).sig?.privateKey ?? (sender as any).sig;
  return {
    json,
    signature: new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, key, over as any),
    ),
  };
};

// ---------------------------------------------------------------- observers
/** The gateway's log (Node, its child, writes to the same file). */
export class ServerLog {
  mark = 0;
  name: string;
  file: string;
  constructor(name: string, file: string) {
    this.name = name;
    this.file = file;
  }
  start() {
    this.mark = fs.statSync(this.file).size;
  }
  fresh() {
    const fd = fs.openSync(this.file, "r");
    const size = fs.statSync(this.file).size;
    const buf = Buffer.alloc(Math.max(0, size - this.mark));
    fs.readSync(fd, buf, 0, buf.length, this.mark);
    fs.closeSync(fd);
    return buf.toString();
  }
  /** Why the gateway dropped or refused offers since start(), plus its ntfy failures as "WARN …". */
  reasons() {
    const out: string[] = [];
    for (const m of this.fresh().matchAll(
      /^f10-gateway: (?:dropped an? (?:local )?offer: (.+)|refused an offer: (.+)|(ntfy (?:publish|subscription) failed.*))$/gm,
    ))
      out.push(m[1] ?? (m[2] ? `refused: ${m[2]}` : `WARN ${m[3]}`));
    return out;
  }
  /** Peers that ended since start(): the gateway's reason and how far each one got. */
  ended() {
    return [
      ...this.fresh().matchAll(
        /^f10-gateway: peer (\d+) ended: (.+) \(ice (true|false), dtls (true|false)\)$/gm,
      ),
    ].map((m) => ({
      peer: Number(m[1]),
      reason: m[2]!,
      ice: m[3] === "true",
      dtls: m[4] === "true",
    }));
  }
}
/**
 * The gateway numbers its peers from 1 and logs each one's end, so a dial's number tells how many
 * peers were built before it. (Its UDP sockets can't be counted from outside: it isn't dumpable, so
 * `ss` attributes none to it and a socket count always reads 0.)
 */
export const peerNumbers = (name: string) => {
  const log = fs.readFileSync(`${H}/servers/server-${name}.log`, "utf8");
  const ids = (re: RegExp) => [...log.matchAll(re)].map((m) => Number(m[1]));
  return {
    opened: ids(/^f10-gateway: peer (\d+) open: /gm),
    ended: new Set(ids(/^f10-gateway: peer (\d+) ended: /gm)),
  };
};
/** Dials once and returns that peer's number. */
export const probePeer = async (env: "a" | "b", pairing: Pairing, actor: string) => {
  const o = await prodDial(pairing, actor);
  if (!o.ok) throw new Error(`probe dial failed: ${describeError(o.error)}`);
  return Math.max(...peerNumbers(env).opened);
};
/** Waits until every peer built so far has ended, so no earlier row still holds a slot. */
export const noPeersLeft = async (env: "a" | "b", pairing: Pairing, actor: string, ms = 75_000) => {
  const last = await probePeer(env, pairing, actor);
  const missing = () => {
    const { ended } = peerNumbers(env);
    return Array.from({ length: last }, (_, i) => i + 1).filter((n) => !ended.has(n));
  };
  for (const t = Date.now(); Date.now() - t < ms && missing().length > 0;) await sleep(200);
  if (missing().length > 0) throw new Error(`peers ${missing().join(",")} never ended`);
};
/** The gateway's PID (Node is its child). */
export const pidOf = (name: string) => Number(fs.readFileSync(`${H}/servers/${name}.pid`, "utf8"));
const ticksOf = (pid: number) => {
  const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return Number(f[11]) + Number(f[12]);
};
export const rssMb = (pid: number) =>
  Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
const childrenOf = (pid: number): number[] => {
  const out: number[] = [];
  try {
    for (const t of fs.readdirSync(`/proc/${pid}/task`)) {
      const kids = fs.readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim();
      if (kids) out.push(...kids.split(" ").map(Number));
    }
  } catch {}
  return out;
};
/** The Node server under the gateway: its direct child running `serve`. */
export const nodePidOf = (name: string) =>
  childrenOf(pidOf(name)).find((p) => {
    try {
      return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").includes("serve");
    } catch {
      return false;
    }
  });
const familyOf = (pid: number): number[] => [pid, ...childrenOf(pid).flatMap(familyOf)];
/** CPU ticks of the gateway plus Node. */
export const familyCpuTicks = (pid: number) =>
  familyOf(pid).reduce((n, p) => {
    try {
      return n + ticksOf(p);
    } catch {
      return n;
    }
  }, 0);

// ---------------------------------------------------------------- the gateway's CLI and state
type Env = "a" | "b";
export const baseDir = (env: Env) => `${H}/servers/base-${env}`;
export const stateDir = (env: Env) => `${baseDir(env)}/gateway`;
/** `f10-gateway <args> --state …`; throws with its stderr when it exits non-zero. */
export const gateway = (env: Env, args: string[]) => {
  const r = spawnSync(GW, [...args, "--state", stateDir(env)], {
    encoding: "utf8",
    timeout: 20_000,
  });
  if (r.status !== 0)
    throw new Error(`f10-gateway ${args[0]} exited ${r.status}: ${r.stderr.trim()}`);
  return r.stdout;
};
/** Pairing link ids by their mailbox topic, for every link this process minted. */
const linkIds = new Map<string, { env: Env; id: string }>();
export const mintLink = (env: Env, extra: string[] = []) => {
  const out = JSON.parse(gateway(env, ["pair", "--json", ...extra])) as {
    url: string;
    pairingLinkId: string;
  };
  linkIds.set(parseLink(out.url).mb, { env, id: out.pairingLinkId });
  return out.url;
};
export const linkIdOf = (mb: string) => {
  const known = linkIds.get(mb);
  if (!known) throw new Error("not a link this run minted");
  return known.id;
};
export const setConfig = (env: Env, key: string, value: string) =>
  gateway(env, ["config", "set", key, value]);
export const status = (env: Env) =>
  JSON.parse(gateway(env, ["status", "--json"])) as {
    subscription: string;
    mailboxes: number;
    liveChannels: number;
    fence: string;
    enabled: boolean;
  };
interface Snapshot {
  pairingLinks: Array<{ id: string }>;
  clientSessions: Array<{
    sessionId: string;
    subject: string;
    permissions: string[];
    connected: boolean;
    client: { label?: string };
  }>;
}
export const devices = (env: Env) => JSON.parse(gateway(env, ["devices", "--json"])) as Snapshot;
/** Live (not revoked, not expired) devices. */
export const liveSessions = (env: Env) => devices(env).clientSessions.length;
export const sessionOf = (env: Env, label: string) =>
  devices(env).clientSessions.find((s) => s.client.label === label)?.sessionId;
export const revoke = (env: Env, id: string) => gateway(env, ["revoke", id]).trim();
/** "unspent" while the gateway still offers the link; it drops the record when spent, revoked or expired. */
export const linkState = (env: Env, mb: string) =>
  devices(env).pairingLinks.some((l) => l.id === linkIdOf(mb)) ? "unspent" : "gone";
/** gateway.json as it is on disk (mode 0600, this user). Holds the environment's private keys: white-box rows only. */
export const readState = (env: Env) =>
  JSON.parse(fs.readFileSync(`${stateDir(env)}/gateway.json`, "utf8"));
/** Waits until the env's ntfy subscription covers every mailbox it should read. */
export const subscribed = async (env: Env, ms = 10_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const s = status(env);
    if (
      s.subscription === "live" &&
      [...proxy.streams].some((x) => x.actor === `env-${env}` && x.topics.length === s.mailboxes)
    )
      return true;
    await sleep(100);
  }
  return false;
};
/** Node's own CLI (dev builds keep Node's direct auth): only for real direct credentials to smuggle. */
export const nodeCli = (env: Env, args: string[]) =>
  execFileSync("node", ["src/bin.ts", ...args, "--base-dir", baseDir(env)], {
    cwd: `${W}/apps/server`,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
