// oxlint-disable effecttsgo/node-builtin-import -- The cases serve temporary files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { RtcHttpRequestHead } from "@t3tools/contracts/rtc";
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
  MAX_OPEN_GUEST_STREAMS,
  MAX_OPEN_STREAMS,
  SEND_WINDOW_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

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
import * as GatewayLink from "../gateway/GatewayLink.ts";
import * as GatewaySessions from "../gateway/GatewaySessions.ts";
import { guestIdentity, identity, makeFakeGateway } from "../gateway/GatewayLink.testkit.ts";
import { T_CLOSE, T_DATA_BIN } from "../gateway/linkFrames.ts";
import * as ServerSettings from "../serverSettings.ts";
import { RtcChannelRequest } from "./RtcChannelRequest.ts";
import { RtcHttpChannel } from "./RtcHttpChannel.ts";
import { type ChannelResponse, FakeChannel, makeClient } from "./RtcHttpChannel.testkit.ts";

const layerGatewayEnvironment = Layer.mergeAll(
  ServerEnvironment.layerIdentity,
  ServerSettings.layerTest(),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rtc-gateway-test-" })));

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
  const quietEnded = yield* Deferred.make<void>();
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
  yield* router.add(
    "GET",
    "/api/guest/session",
    Effect.map(RtcChannelRequest, (channel) =>
      HttpServerResponse.jsonUnsafe({ guest: channel?.session.guest ?? null }),
    ),
  );
  yield* router.add(
    "GET",
    "/api/guest/as-device",
    HttpServerRequest.HttpServerRequest.pipe(
      Effect.flatMap(auth.authenticateHttpRequest),
      Effect.as(HttpServerResponse.text("authenticated")),
      Effect.catch(deny),
    ),
  );
  yield* router.add(
    "GET",
    "/api/guest/quiet",
    Effect.succeed(
      HttpServerResponse.stream(
        Stream.concat(Stream.make(new Uint8Array(10)), Stream.never).pipe(
          Stream.ensuring(Deferred.succeed(quietEnded, undefined)),
        ),
      ),
    ),
  );
  yield* router.add(
    "GET",
    "/api/guest/mib/*",
    Effect.map(HttpServerRequest.HttpServerRequest, ({ url }) =>
      HttpServerResponse.uint8Array(new Uint8Array(Number(url.split("/").at(-1)) * 1024 * 1024)),
    ),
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
          () => ({ size: 0, sum: 0, pieces: 0 }),
          (acc, chunk) => {
            for (const byte of chunk) acc.sum = (acc.sum + byte) % 1_000_003;
            acc.size += chunk.byteLength;
            acc.pieces += 1;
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
  return { reached, interrupted, quietEnded, releaseUpload, filled };
});

const serveSession = Effect.fn("serveSession")(function* (
  session: EnvironmentAuth.AuthenticatedSession,
) {
  const frames = yield* Queue.unbounded<HttpChannelFrame>();
  const channel = new FakeChannel(frames);
  const server = yield* RtcHttpServer.make;
  yield* Effect.forkScoped(server.serve(channel, session), { startImmediately: true });
  return { channel, client: makeClient((bytes) => channel.deliver(bytes), frames) };
});

const serveGuest = Effect.fn("serveGuest")(function* (share: string) {
  const guest = guestIdentity("browser", share, yield* Clock.currentTimeMillis);
  yield* (yield* GatewaySessions.GatewaySessions).upsert(guest);
  return yield* serveSession(GatewaySessions.authenticatedSession(guest));
});

/** A channel served as a fresh session with read and operate scopes. */
const serveChannel = Effect.fn("serveChannel")(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const issued = yield* sessions.issue({
    subject: "rtc-device",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const session: EnvironmentAuth.AuthenticatedSession = {
    sessionId: issued.sessionId,
    subject: "rtc-device",
    method: issued.method,
    scopes: issued.scopes,
  };
  return { ...(yield* serveSession(session)), session, sessions };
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
          get("/api/guest/session"),
          get("/api/Guest/session/"),
          get("/api/assets/../guest/session"),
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

  it.effect("serves a guest the guest routes as its share, and nothing else", () =>
    withChannel(
      Effect.gen(function* () {
        const { reached } = yield* addRoutes();
        const share = "g".repeat(22);
        const { client } = yield* serveGuest(share);
        const answer = (head: RtcHttpRequestHead) => client.response(client.request(head));

        assert.deepStrictEqual(json(yield* answer(get("/api/guest/session"))), { guest: share });
        // Not even a route that asks only for some session takes a guest's.
        assert.strictEqual((yield* answer(get("/api/guest/as-device"))).status, 401);
        for (const path of [
          "/",
          "/api/guest",
          "/api/guestbook",
          "/api/projects",
          "/api/assets/x",
          "/api/auth/session",
          "/epub-preview.html",
          "/api/guest/../projects",
          "/api/guest/%2e%2e/projects",
          "/api/guest/..%2fprojects",
          "/api/guest%2f..%2f..%2fapi/projects",
          "/api/guest//projects",
          "/api/guest;/../projects",
        ]) {
          assert.strictEqual((yield* answer(get(path))).status, 404, path);
        }
        const upgrade = { ...get("/api/guest/session"), ws: true } as const;
        assert.strictEqual((yield* answer(upgrade)).status, 404);
        assert.strictEqual(reached.blocked, 0);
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
        const { pieces: _, ...result } = JSON.parse(new TextDecoder().decode(next.data));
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

        // Unread one-byte frames are stored together, or a window of them takes tens of MiB.
        const tiny = client.request({ m: "POST", p: "/api/attachments/upload/slow", h: [] });
        const body = ASSET.subarray(0, 40_000);
        for (const byte of body) client.send(encodeData(tiny, Uint8Array.of(byte)));
        client.send(encodeEnd(tiny));
        yield* Deferred.succeed(releaseUpload, undefined);
        assert.deepStrictEqual(json(yield* client.response(tiny)), {
          size: body.byteLength,
          sum: body.reduce((acc, byte) => (acc + byte) % 1_000_003, 0),
          pieces: 3,
        });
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
        const { client, interrupted, quietEnded } = yield* open();
        const id = client.request(get("/api/orchestration/hang"));
        yield* Effect.yieldNow;
        client.send(encodeReset(id, "cancel"));
        yield* Deferred.await(interrupted);

        const { client: guest } = yield* serveGuest("g".repeat(22));
        const stream = guest.request(get("/api/guest/quiet"));
        assert.deepStrictEqual((yield* guest.take(stream)).type, "res");
        assert.deepStrictEqual((yield* guest.take(stream)).type, "data");
        guest.send(encodeReset(stream, "cancel"));
        yield* Deferred.await(quietEnded);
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

  it.effect("ends a guest's response that stays unread, never its quiet event stream", () =>
    withChannel(
      Effect.gen(function* () {
        const { client: device } = yield* open();
        const { client: guest } = yield* serveGuest("g".repeat(22));
        const unread = guest.request(get("/api/guest/mib/1"));
        const quiet = guest.request(get("/api/guest/quiet"));
        const paused = device.request(get("/api/orchestration/big"));
        const received = Effect.fn(function* (client: typeof guest, id: number, bytes: number) {
          assert.strictEqual((yield* client.take(id)).type, "res");
          for (let left = bytes; left > 0;) {
            const frame = yield* client.take(id);
            if (frame.type !== "data") return assert.fail(`expected DATA, got ${frame.type}`);
            left -= frame.data.byteLength;
          }
        });
        yield* received(guest, unread, INITIAL_CREDIT);
        yield* received(guest, quiet, 10);
        yield* received(device, paused, INITIAL_CREDIT);
        for (let second = 0; second < 50; second += 5) yield* TestClock.adjust("5 seconds");
        // Read a little: the wait starts again.
        guest.send(encodeCredit(unread, 10));
        for (let second = 0; second < 50; second += 5) yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(
          (yield* guest.queued(unread)).map(({ type }) => type),
          ["data"],
        );
        for (let second = 0; second < 600; second += 5) yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual((yield* guest.queued(unread)).at(-1), {
          type: "reset",
          stream: unread,
          code: "timeout",
        });
        assert.deepStrictEqual(yield* guest.queued(quiet), []);
        assert.deepStrictEqual(yield* device.queued(paused), []);
      }),
    ),
  );

  it.effect("bounds what a guest's channel keeps open and leaves unread", () =>
    withChannel(
      Effect.gen(function* () {
        yield* addRoutes();
        const { client } = yield* serveGuest("g".repeat(22));
        // One response may be any size; beside it there is room for one of these, not two.
        const large = client.request(get("/api/guest/mib/8"));
        const small = [3, 3].map((mib) => client.request(get(`/api/guest/mib/${mib}`)));
        let frame = yield* client.take(large);
        while (frame.type !== "reset") frame = yield* client.take(large);
        assert.strictEqual(frame.code, "too_large");
        for (const id of small) {
          assert.notInclude(
            (yield* client.queued(id)).map(({ type }) => type),
            "reset",
          );
        }

        const quiet = Array.from({ length: MAX_OPEN_GUEST_STREAMS - 1 }, () =>
          client.request(get("/api/guest/quiet")),
        );
        assert.deepStrictEqual(yield* client.take(quiet.at(-1)!), {
          type: "reset",
          stream: quiet.at(-1)!,
          code: "refused",
        });
        assert.strictEqual((yield* client.take(quiet.at(-2)!)).type, "res");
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

describe("RtcHttpServer over the gateway link", () => {
  it.effect("serves an http channel as the gateway's session until it is revoked", () =>
    withChannel(
      Effect.gen(function* () {
        yield* addRoutes();
        const fake = yield* makeFakeGateway;
        const ended = yield* Deferred.make<GatewayLink.LinkEnd>();
        const link = yield* GatewayLink.GatewayLink.pipe(
          Effect.provide(
            GatewayLink.layerSocket(fake.node, {
              packaged: false,
              onEnd: (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid),
            }).pipe(Layer.provide(layerGatewayEnvironment)),
          ),
        );
        const server = yield* RtcHttpServer.make;
        yield* Effect.forkScoped(
          link
            .run(() => Effect.die("rpc reached"))
            .pipe(Effect.provideService(RtcHttpChannel, server)),
        );
        fake.hello();
        fake.open(1, {
          peer: 1,
          kind: "http",
          identity: identity("phone", [AuthOrchestrationReadScope], yield* Clock.currentTimeMillis),
        });
        // The gateway's side: what Node sends is drained, and credited, right away.
        const frames = yield* Queue.unbounded<HttpChannelFrame>();
        yield* fake.next(T_DATA_BIN).pipe(
          Effect.flatMap((frame) => {
            fake.credit(1, frame.payload.byteLength);
            const decoded = decodeFrame(new Uint8Array(frame.payload));
            return decoded === undefined
              ? Effect.die(new Error("malformed frame from the server"))
              : Queue.offer(frames, decoded);
          }),
          Effect.forever,
          Effect.forkScoped,
        );
        const client = makeClient((bytes) => fake.data(1, bytes), frames);

        const projects = json(yield* client.response(client.request(get("/api/projects"))));
        assert.deepStrictEqual(
          { sessionId: projects.sessionId, scopes: projects.scopes },
          { sessionId: "phone", scopes: [AuthOrchestrationReadScope] },
        );
        // Larger than the server's send window: it finishes only as CREDIT comes back.
        const whole = yield* client.response(client.request(get("/api/assets/x")));
        assert.deepStrictEqual(whole.body, ASSET);

        // The whole channel ends with the session, streams included; the per-request re-read
        // (tested above) covers a request that races the revoke.
        fake.revoked("phone");
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);
      }),
    ),
  );
});
