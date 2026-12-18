// oxlint-disable effecttsgo/node-builtin-import -- The end-to-end case drives the Go test peer as a subprocess and serves a temporary file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type RtcHttpRequestHead,
} from "@t3tools/contracts";
import { DEV_RTC_PEER, DEV_RTC_TEST_PEER } from "@t3tools/host-files/manifest";
import {
  decodeFrame,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeRequest,
  encodeReset,
  type HttpChannelFrame,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  MAX_OPEN_STREAMS,
  SEND_WINDOW_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpPlatform,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { requestUrl } from "../requestUrl.ts";
import * as RtcHttpServer from "./RtcHttpServer.ts";
import * as RtcPeers from "./RtcPeers.ts";
import { type ChannelResponse, FakeChannel, makeClient } from "./RtcHttpChannel.testkit.ts";

const json = (response: ChannelResponse) => JSON.parse(new TextDecoder().decode(response.body));
const get = (p: string, h: Array<[string, string]> = []): RtcHttpRequestHead => ({
  m: "GET",
  p,
  h,
});

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rtc-http-test-" })),
);

const layer = Layer.mergeAll(layerAuth, HttpRouter.layer, NodeHttpPlatform.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const tempFile = (bytes: Uint8Array) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rtc-http-"));
      const path = NodePath.join(dir, "asset.bin");
      NodeFS.writeFileSync(path, bytes);
      return { dir, path };
    }),
    ({ dir }) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  ).pipe(Effect.map(({ path }) => path));

const ASSET = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251);

/** Registers the routes the cases use, on paths the channel allows and ones it never does. */
const addRoutes = Effect.fn("addRoutes")(function* () {
  const router = yield* HttpRouter.HttpRouter;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const platform = yield* HttpPlatform.HttpPlatform;
  const assetPath = yield* tempFile(ASSET);
  const reached = { minted: 0, blocked: 0 };
  const interrupted = yield* Deferred.make<void>();
  const releaseUpload = yield* Deferred.make<void>();
  const deny = () => Effect.succeed(HttpServerResponse.text("denied", { status: 401 }));

  yield* router.add(
    "GET",
    "/api/projects",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = yield* auth.authenticateHttpRequest(request);
      return HttpServerResponse.jsonUnsafe({
        sessionId: session.sessionId,
        scopes: session.scopes,
        cookie: request.headers.cookie ?? null,
        authorization: request.headers.authorization ?? null,
        forwarded: request.headers["x-forwarded-for"] ?? null,
        url: Option.getOrUndefined(requestUrl(request))?.href ?? null,
      });
    }).pipe(Effect.catch(deny)),
  );
  // Served with Range like the asset route: a file response, streamed from disk.
  yield* router.add(
    "GET",
    "/api/assets/*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range ? Number(range[2]) : ASSET.byteLength - 1;
      return yield* HttpServerResponse.file(assetPath, {
        status: range ? 206 : 200,
        offset: start,
        bytesToRead: end - start + 1,
        headers: range ? { "content-range": `bytes ${start}-${end}/${ASSET.byteLength}` } : {},
      }).pipe(Effect.provideService(HttpPlatform.HttpPlatform, platform), Effect.orDie);
    }),
  );
  yield* router.add(
    "POST",
    "/api/attachments/upload/*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.url.endsWith("/slow")) yield* Deferred.await(releaseUpload);
      const bytes = yield* request.stream.pipe(
        Stream.runFold(
          () => ({ size: 0, sum: 0 }),
          (acc, chunk) => {
            for (const byte of chunk) acc.sum = (acc.sum + byte) % 1_000_003;
            acc.size += chunk.byteLength;
            return acc;
          },
        ),
        Effect.orDie,
      );
      return HttpServerResponse.jsonUnsafe(bytes);
    }),
  );
  yield* router.add(
    "GET",
    "/api/orchestration/huge-head",
    Effect.succeed(HttpServerResponse.text("body", { headers: { link: "x".repeat(70_000) } })),
  );
  yield* router.add(
    "GET",
    "/api/orchestration/big",
    Effect.succeed(HttpServerResponse.uint8Array(new Uint8Array(4 * SEND_WINDOW_BYTES))),
  );
  // Sends on an upgraded socket as fast as it can, as Effect's writer does whatever the client takes.
  yield* router.add(
    "GET",
    "/api/orchestration/flood",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      yield* socket.reader;
      const writer = yield* socket.writer;
      const chunk = new Uint8Array(1024 * 1024);
      while (true) yield* writer.write(chunk);
    }).pipe(Effect.scoped, Effect.orDie),
  );
  // Queues `mib` MiB on an upgraded socket, then holds it open.
  const filled = yield* Queue.unbounded<number>();
  yield* router.add(
    "GET",
    "/api/orchestration/fill",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const mib = Number(new URL(request.url, "http://x").searchParams.get("mib"));
      const socket = yield* request.upgrade;
      yield* socket.reader;
      const writer = yield* socket.writer;
      for (let i = 0; i < mib; i++) yield* writer.write(new Uint8Array(1024 * 1024));
      Queue.offerUnsafe(filled, mib);
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.orDie),
  );
  yield* router.add(
    "GET",
    "/api/orchestration/hang",
    Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
  );
  for (const path of [
    "/oauth/token",
    "/api/auth/browser-session",
    "/api/auth/websocket-ticket",
    "/api/auth/websocket-ticket/:use",
  ] as const) {
    yield* router.add(
      "POST",
      path,
      Effect.sync(() => {
        reached.minted += 1;
        return HttpServerResponse.text("minted");
      }),
    );
  }
  yield* router.add(
    "*",
    "/*",
    Effect.sync(() => {
      reached.blocked += 1;
      return HttpServerResponse.text("reached");
    }),
  );
  return { reached, interrupted, releaseUpload, filled };
});

/** A channel served as a fresh session with read and operate scopes. */
const serveChannel = Effect.fn("serveChannel")(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const issued = yield* sessions.issue({
    subject: "rtc-device",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const frames = yield* Queue.unbounded<HttpChannelFrame>();
  const channel = new FakeChannel(frames);
  const server = yield* RtcHttpServer.make;
  const session: EnvironmentAuth.AuthenticatedSession = {
    sessionId: issued.sessionId,
    subject: "rtc-device",
    method: issued.method,
    scopes: issued.scopes,
  };
  yield* Effect.forkScoped(server.serve(channel, session), { startImmediately: true });
  const client = makeClient((bytes) => channel.deliver(bytes), frames);
  return { channel, client, session, sessions };
});

const open = Effect.fn("open")(function* () {
  const routes = yield* addRoutes();
  return { ...(yield* serveChannel()), ...routes };
});

const withChannel = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(layer));

const layerStaticConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const staticDir = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rtc-static-"));
        NodeFS.writeFileSync(NodePath.join(dir, "index.html"), "<!doctype html>app");
        NodeFS.writeFileSync(NodePath.join(dir, "epub-preview.html"), "<!doctype html>reader");
        NodeFS.mkdirSync(NodePath.join(dir, "assets"));
        NodeFS.writeFileSync(NodePath.join(dir, "assets", "reader-AbCd1234.js"), "export {}");
        return dir;
      }),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    return { ...config, staticDir };
  }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rtc-static-test-" }))),
).pipe(Layer.provideMerge(NodeServices.layer));

/** The real static app route, serving a built index.html, in place of the cases' routes. */
const layerStaticApp = Layer.mergeAll(
  layerAuth,
  ServerHttp.layerStaticAndDevRoute.pipe(
    HttpRouter.provideRequest(layerStaticConfig),
    Layer.provideMerge(HttpRouter.layer),
  ),
  NodeHttpPlatform.layer,
).pipe(
  Layer.provideMerge(layerStaticConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("RtcHttpServer", () => {
  it.effect("answers as the channel's session whatever credentials the request carries", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, session, sessions } = yield* open();
        const other = yield* sessions.issue({ subject: "someone-else" });
        const id = client.request(
          get("/api/projects?wsTicket=x&dpop=y&keep=1", [
            ["Cookie", `t3_session=${other.token}`],
            ["Authorization", `Bearer ${other.token}`],
            ["X-Forwarded-For", "127.0.0.1"],
            ["Host", "localhost"],
          ]),
        );
        const body = json(yield* client.response(id));
        assert.strictEqual(body.sessionId, session.sessionId);
        assert.isNull(body.cookie);
        assert.isNull(body.authorization);
        assert.isNull(body.forwarded);
        // What routes see, so no hostname check takes a channel request for a local one.
        assert.strictEqual(body.url, "http://rtc.invalid/api/projects?keep=1");
      }),
    ),
  );

  it.effect("re-reads the grant: a revoked session's next request is refused", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, session, sessions } = yield* open();
        assert.strictEqual(
          (yield* client.response(client.request(get("/api/projects")))).status,
          200,
        );
        yield* sessions.revoke(session.sessionId);
        const refused = yield* client.response(client.request(get("/api/assets/x")));
        assert.strictEqual(refused.status, 401);
      }),
    ),
  );

  it.effect("reaches only first-party routes, never credential-minting ones", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, reached } = yield* open();
        const post = (p: string): RtcHttpRequestHead => ({ m: "POST", p, h: [] });
        for (const head of [
          post("/oauth/token"),
          post("/api/auth/browser-session"),
          post("/api/auth/websocket-ticket"),
          post("/api/auth/websocket-ticket/rpc"),
          get("/api/observability/v1/traces"),
          get("/mcp"),
          get("/api/guest/thread"),
          get("/"),
          get("/api/voice/cloud/openrouter/callback"),
          // The router ignores case and a trailing slash, cuts at `;`, and decodes.
          get("/api/voice/cloud/openrouter/callback/"),
          get("/api/voice/cloud/OpenRouter/callback"),
          get("/api/voice/cloud/openrouter/callback;x"),
          get("/api/voice/cloud/openrouter/c%61llback"),
          get("/api/assets/../../oauth/token"),
          get("/api/assets/%2e%2e/%2e%2e/oauth/token"),
          get("/api//auth/browser-session"),
          get("/api/assets%2F..%2F..%2Foauth/token"),
        ]) {
          const id = client.request(head, new Uint8Array(0));
          assert.strictEqual((yield* client.response(id)).status, 404, head.p);
        }
        assert.deepStrictEqual(reached, { minted: 0, blocked: 0 });
      }),
    ),
  );

  it.effect("serves only the EPUB reader's files of the static app, never its fallback", () =>
    Effect.gen(function* () {
      const { client } = yield* serveChannel();
      for (const path of [
        "/api/auth/clients/revoke-others",
        "/api/projects/nope",
        "/",
        "/index.html",
        "/assets/missing-AbCd1234.js",
        "/assets/../index.html",
        "/f10-sw.js",
      ]) {
        const response = yield* client.response(client.request(get(path)));
        assert.strictEqual(response.status, 404, path);
      }
      for (const [path, body] of [
        ["/epub-preview.html", "<!doctype html>reader"],
        ["/assets/reader-AbCd1234.js", "export {}"],
      ] as const) {
        const response = yield* client.response(client.request(get(path)));
        assert.strictEqual(response.status, 200, path);
        assert.strictEqual(new TextDecoder().decode(response.body), body, path);
      }
    }).pipe(Effect.scoped, Effect.provide(layerStaticApp)),
  );

  it.effect("streams a file with Range and takes an upload larger than the credit window", () =>
    withChannel(
      Effect.gen(function* () {
        const { client } = yield* open();
        const ranged = yield* client.response(
          client.request(get("/api/assets/x", [["range", "bytes=100000-299999"]])),
        );
        assert.strictEqual(ranged.status, 206);
        assert.deepStrictEqual(ranged.body, ASSET.subarray(100_000));
        // The client may send INITIAL_CREDIT up front, then only what the server grants back.
        const id = client.nextId();
        const body = ASSET;
        client.send(
          encodeRequest(id, {
            m: "POST",
            p: "/api/attachments/upload/x",
            h: [["content-length", String(body.byteLength)]],
          }),
        );
        let sent = 0;
        let credit = INITIAL_CREDIT;
        while (sent < body.byteLength) {
          while (credit === 0) {
            const frame = yield* client.take(id);
            if (frame.type === "credit") credit += frame.bytes;
          }
          const size = Math.min(MAX_DATA_BYTES, credit, body.byteLength - sent);
          client.send(encodeData(id, body.subarray(sent, sent + size)));
          sent += size;
          credit -= size;
        }
        client.send(encodeEnd(id));
        let frame = yield* client.take(id);
        while (frame.type === "credit") frame = yield* client.take(id);
        assert.strictEqual(frame.type, "res");
        let next = yield* client.take(id);
        while (next.type !== "data") next = yield* client.take(id);
        const result = JSON.parse(new TextDecoder().decode(next.data));
        assert.deepStrictEqual(result, {
          size: body.byteLength,
          sum: body.reduce((acc, byte) => (acc + byte) % 1_000_003, 0),
        });
      }),
    ),
  );

  it.effect("holds a slow reader's upload to its credit and resets a client that ignores it", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, releaseUpload } = yield* open();
        const id = client.request({ m: "POST", p: "/api/attachments/upload/slow", h: [] });
        for (let sent = 0; sent < INITIAL_CREDIT; sent += MAX_DATA_BYTES) {
          client.send(encodeData(id, new Uint8Array(MAX_DATA_BYTES)));
        }
        client.send(encodeData(id, new Uint8Array(1)));
        // Nothing was read, so no CREDIT came back first: the byte over the window resets it.
        assert.deepStrictEqual(yield* client.take(id), {
          type: "reset",
          stream: id,
          code: "protocol",
        });
        yield* Deferred.succeed(releaseUpload, undefined);
      }),
    ),
  );

  it.effect("answers 502 for a response head too big for a frame and keeps the channel", () =>
    withChannel(
      Effect.gen(function* () {
        const { channel, client } = yield* open();
        const huge = yield* client.response(client.request(get("/api/orchestration/huge-head")));
        assert.strictEqual(huge.status, 502);
        assert.strictEqual(huge.body.byteLength, 0);
        assert.strictEqual(channel.readyState, "open");
        const next = yield* client.response(client.request(get("/api/projects")));
        assert.strictEqual(next.status, 200);
      }),
    ),
  );

  it.effect("sends only while the channel's buffer is under the window, round-robin", () =>
    withChannel(
      Effect.gen(function* () {
        const { channel, client } = yield* open();
        // Full until both responses have started, so neither gets ahead.
        channel.held = true;
        channel.bufferedAmount = SEND_WINDOW_BYTES;
        const first = client.request(get("/api/orchestration/big"));
        const second = client.request(get("/api/orchestration/big"));
        client.send(encodeCredit(first, 8 * SEND_WINDOW_BYTES));
        client.send(encodeCredit(second, 8 * SEND_WINDOW_BYTES));
        assert.strictEqual((yield* client.take(first)).type, "res");
        assert.strictEqual((yield* client.take(second)).type, "res");
        assert.strictEqual(yield* Queue.size(channel.frames), 0);
        channel.drain();
        const order: Array<number> = [];
        // Below the window the server is still sending, so a frame is on its way.
        while (
          channel.bufferedAmount < SEND_WINDOW_BYTES ||
          (yield* Queue.size(channel.frames)) > 0
        ) {
          const frame = yield* Queue.take(channel.frames);
          if (frame.type === "data") order.push(frame.stream);
        }
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Queue.size(channel.frames), 0);
        assert.isAtMost(channel.bufferedAmount, SEND_WINDOW_BYTES + MAX_DATA_BYTES + 32);
        assert.deepStrictEqual(order.slice(0, 4), [first, second, first, second]);
        channel.drain();
        assert.isAbove(yield* Queue.size(channel.frames), 0);
      }),
    ),
  );

  it.effect("resets a WebSocket whose client stops granting credit instead of queueing", () =>
    withChannel(
      Effect.gen(function* () {
        const { client } = yield* open();
        const id = client.request({ m: "GET", p: "/api/orchestration/flood", h: [], ws: true });
        let frame = yield* client.take(id);
        assert.deepStrictEqual(frame.type === "res" ? frame.head.s : frame.type, 101);
        let received = 0;
        do {
          frame = yield* client.take(id);
          if (frame.type === "data") received += frame.data.byteLength;
        } while (frame.type === "data");
        assert.deepStrictEqual(frame, { type: "reset", stream: id, code: "too_large" });
        assert.strictEqual(received, INITIAL_CREDIT);
      }),
    ),
  );

  it.effect("resets the fullest WebSocket once the channel's sockets queue past the budget", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, filled } = yield* open();
        const ws = (mib: number) =>
          client.request({ m: "GET", p: `/api/orchestration/fill?mib=${mib}`, h: [], ws: true });
        // 8 + 16 × 4 MiB is over 64 MiB; whenever it crosses, the 8 MiB socket is the fullest.
        const big = ws(8);
        const small = Array.from({ length: 16 }, () => ws(4));
        for (let done = 0; done < small.length;) if ((yield* Queue.take(filled)) === 4) done++;
        let frame = yield* client.take(big);
        while (frame.type !== "reset") frame = yield* client.take(big);
        assert.strictEqual(frame.code, "too_large");
        for (const id of small) {
          for (const queued of yield* client.queued(id))
            assert.notStrictEqual(queued.type, "reset");
        }
      }),
    ),
  );

  it.effect("interrupts the route when the client cancels", () =>
    withChannel(
      Effect.gen(function* () {
        const { client, interrupted } = yield* open();
        const id = client.request(get("/api/orchestration/hang"));
        yield* Effect.yieldNow;
        client.send(encodeReset(id, "cancel"));
        yield* Deferred.await(interrupted);
      }),
    ),
  );

  it.effect("resets a request body that stalls with credit open", () =>
    withChannel(
      Effect.gen(function* () {
        const { client } = yield* open();
        const id = client.request({ m: "POST", p: "/api/attachments/upload/x", h: [] });
        // The route reads it, then waits on the client, which still has credit.
        client.send(encodeData(id, new Uint8Array(10)));
        for (let second = 0; second < 70; second += 5) yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(yield* client.take(id), {
          type: "reset",
          stream: id,
          code: "timeout",
        });
      }),
    ),
  );

  it.effect("refuses streams over the cap and closes the channel on a protocol error", () =>
    withChannel(
      Effect.gen(function* () {
        const { channel, client } = yield* open();
        const ids = Array.from({ length: MAX_OPEN_STREAMS + 1 }, () =>
          client.request(get("/api/orchestration/hang")),
        );
        assert.deepStrictEqual(yield* client.take(ids.at(-1)!), {
          type: "reset",
          stream: ids.at(-1)!,
          code: "refused",
        });
        assert.strictEqual(channel.readyState, "open");
        client.send(encodeRequest(1, get("/api/projects")));
        assert.strictEqual(channel.readyState, "closed");
      }),
    ),
  );
});

const SIDECAR = process.env.F10_RTC_PEER_PATH || NodeURL.fileURLToPath(DEV_RTC_PEER);
const TEST_PEER =
  process.env.F10_RTC_PEER_TESTPEER_PATH || NodeURL.fileURLToPath(DEV_RTC_TEST_PEER);

describe("RtcHttpServer over the Pion sidecar", () => {
  it.effect('fetches a file with Range and uploads a body over a real "http" channel', () =>
    Effect.gen(function* () {
      for (const path of [SIDECAR, TEST_PEER]) {
        if (!NodeFS.existsSync(path)) {
          return yield* Effect.die(new Error("Run `vp run rtc:peer` (needs Nix) for this test."));
        }
      }
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(TEST_PEER, ["-http"], { stdio: ["pipe", "pipe", "inherit"] }),
        ),
        (process) => Effect.sync(() => process.kill("SIGKILL")),
      );
      const lines = yield* Queue.unbounded<string>();
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) =>
        Queue.offerUnsafe(lines, line),
      );
      const next = Effect.fn("testPeer.next")(function* (prefix: string) {
        for (;;) {
          const line = yield* Queue.take(lines);
          if (line.startsWith("error ")) return yield* Effect.die(new Error(line));
          if (line.startsWith(prefix)) return line.slice(prefix.length);
        }
      });
      const offer = Buffer.from(yield* next("offer "), "base64").toString("utf8");
      const peers = yield* RtcPeers.RtcPeers;
      const peer = yield* peers.answer(offer);
      child.stdin.write(`answer ${Buffer.from(peer.answerSdp).toString("base64")}\n`);
      const { session } = yield* open();
      const server = yield* RtcHttpServer.make;
      yield* Effect.forkScoped(server.serve(peer.http, session), { startImmediately: true });
      yield* next("http-open");

      const frames = yield* Queue.unbounded<HttpChannelFrame>();
      yield* next("http-msg-bin ").pipe(
        Effect.flatMap((b64) => {
          const frame = decodeFrame(Buffer.from(b64, "base64"));
          return frame === undefined
            ? Effect.die(new Error("malformed frame from the server"))
            : Queue.offer(frames, frame);
        }),
        Effect.forever,
        Effect.forkScoped,
      );
      const client = makeClient(
        (bytes) => child.stdin.write(`http-send-bin ${Buffer.from(bytes).toString("base64")}\n`),
        frames,
      );

      const ranged = yield* client.response(
        client.request(get("/api/assets/x", [["range", "bytes=1000-199999"]])),
      );
      assert.strictEqual(ranged.status, 206);
      assert.include(
        ranged.headers.map(([name]) => name),
        "content-range",
      );
      assert.deepStrictEqual(ranged.body, ASSET.subarray(1000, 200_000));

      const body = ASSET.subarray(0, 200_000);
      const uploaded = json(
        yield* client.response(
          client.request(
            {
              m: "POST",
              p: "/api/attachments/upload/x",
              h: [["content-length", String(body.byteLength)]],
            },
            body,
          ),
        ),
      );
      assert.strictEqual(uploaded.size, body.byteLength);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          RtcPeers.layerTest().pipe(
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ F10_RTC_PEER_PATH: SIDECAR })),
            ),
            Layer.provide(
              Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto),
            ),
          ),
        ),
      ),
    ),
  );
});
