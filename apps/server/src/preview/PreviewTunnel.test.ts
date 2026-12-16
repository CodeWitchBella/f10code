import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicySummary,
  type ServerSettings,
} from "@t3tools/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain subprocess that only listens, to own a port this process doesn't.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { encodeWsData, type HttpChannelFrame } from "@t3tools/shared/rtc/httpChannelFrames";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { FakeChannel, makeClient } from "../rtc/RtcHttpChannel.testkit.ts";
import * as RtcHttpServer from "../rtc/RtcHttpServer.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Set<NodeNet.Socket> }>((resolve) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            onConnection(socket);
          });
          server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
        }),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ server }) => ({ port: (server.address() as NodeNet.AddressInfo).port })));

/** Settings the route reads; `set` publishes a change as the real service does. */
const makeSettings = Effect.fn(function* (
  enablePreviewTunnel = true,
  managedPolicy?: ManagedPolicySummary,
  /** Applied right after the first read, as a change landing while a tunnel dials. */
  afterFirstRead?: Partial<ServerSettings>,
) {
  const current = yield* Ref.make<ServerSettings>({
    ...DEFAULT_SERVER_SETTINGS,
    enablePreviewTunnel,
  });
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const set = (patch: Partial<ServerSettings>) =>
    Ref.updateAndGet(current, (settings) => ({ ...settings, ...patch })).pipe(
      Effect.flatMap((settings) => PubSub.publish(changes, settings)),
    );
  let pendingChange = afterFirstRead;
  return {
    set,
    layer: Layer.mock(ServerSettingsService, {
      managedPolicy,
      getSettings: Ref.get(current).pipe(
        Effect.tap(() => {
          const change = pendingChange;
          pendingChange = undefined;
          return change ? set(change) : Effect.void;
        }),
      ),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    }),
  };
});

/** Serves the tunnel route; `wsTicket=reader` authenticates without terminal:operate. */
const serveTunnel = (
  sessionInvalidated: Effect.Effect<void> = Effect.never,
  settings?: Layer.Layer<ServerSettingsService>,
) =>
  Effect.gen(function* () {
    const settingsLayer = settings ?? (yield* makeSettings()).layer;
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(PreviewTunnel.layer.pipe(Layer.provide(settingsLayer))),
        Layer.provide(
          Layer.mock(SessionStore.SessionStore, {
            cookieName: "t3_session",
            legacyCookieName: undefined,
            awaitInvalidation: () => sessionInvalidated,
          }),
        ),
        Layer.provide(
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateWebSocketUpgrade: (request) =>
              Effect.succeed({
                sessionId: AuthSessionId.make("tunnel-test"),
                subject: "tunnel-test",
                method: "bearer-access-token",
                scopes: request.url.includes("wsTicket=reader")
                  ? [AuthOrchestrationReadScope]
                  : [AuthOrchestrationReadScope, AuthTerminalOperateScope],
              }),
          }),
        ),
      ),
    );
    const origin = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    return { origin: `ws://${origin.host}`, port: Number(origin.port) };
  });

const openTunnel = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );

/** How the route turned down a tunnel: its status, and whether it marked the port as the reason. */
const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; portRefused: boolean }>((resolve, reject) => {
        client.on("unexpected-response", (_request, response) =>
          resolve({
            status: response.statusCode,
            portRefused:
              response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
          }),
        );
        client.on("open", () => reject(new Error("tunnel opened")));
        client.on("error", reject);
      }),
  );

it.effect("pipes bytes both ways between the WebSocket and the loopback port", () =>
  Effect.gen(function* () {
    const upstream = yield* childListener;
    const tunnel = yield* serveTunnel();
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    const clientReceived: number[] = [];
    const done = Promise.withResolvers<void>();
    client.on("error", done.reject);
    client.on("open", () => client.send(Uint8Array.of(0x01, 0x02, 0x03)));
    client.on("message", (data: Buffer) => {
      clientReceived.push(...data);
      if (clientReceived.length === 3) done.resolve();
    });
    yield* Effect.promise(() => done.promise);
    expect(clientReceived).toEqual([0x01, 0x02, 0x03]);
  }),
);

it.effect.each([
  { case: "the server's own port", target: "self", ticket: "operator", portRefused: true },
  {
    case: "a session without terminal:operate",
    target: "listed",
    ticket: "reader",
    portRefused: false,
  },
] as const)("refuses $case with 403 before dialling", ({ target, ticket, portRefused }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const countDial = (socket: NodeNet.Socket) => {
      dialled++;
      socket.destroy();
    };
    const listed = yield* listen(countDial);
    const tunnel = yield* serveTunnel();
    const port = { listed: listed.port, self: tunnel.port }[target];
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${port}&wsTicket=${ticket}`,
    );
    const response = yield* refusal(client);
    expect(response).toEqual({ status: 403, portRefused });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when its session is revoked", () =>
  Effect.gen(function* () {
    const upstream = yield* childListener;
    const revoked = yield* Deferred.make<void>();
    const tunnel = yield* serveTunnel(Deferred.await(revoked));
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* Deferred.succeed(revoked, undefined);
    yield* Effect.promise(() => Promise.all([clientClosed, upstream.closed]));
  }),
);

it.effect.each([
  { case: "the setting", enabled: false, policy: undefined },
  {
    case: "a policy, whatever the setting",
    enabled: true,
    policy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { previewTunnel: false },
    } satisfies ManagedPolicySummary,
  },
])("refuses every tunnel with 403 when $case turns it off", ({ enabled, policy }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const listed = yield* listen((socket) => {
      dialled++;
      socket.destroy();
    });
    const settings = yield* makeSettings(enabled, policy);
    const tunnel = yield* serveTunnel(Effect.never, settings.layer);
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${listed.port}`);
    const status = yield* Effect.promise(
      () =>
        new Promise<{ status: number | undefined; disabled: boolean }>((resolve, reject) => {
          client.on("unexpected-response", (_request, response) =>
            resolve({
              status: response.statusCode,
              disabled:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
            }),
          );
          client.on("open", () => reject(new Error("tunnel opened")));
          client.on("error", reject);
        }),
    );
    expect(status).toEqual({ status: 403, disabled: true });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when the setting turns it off", () =>
  Effect.gen(function* () {
    const upstream = yield* childListener;
    const settings = yield* makeSettings();
    const tunnel = yield* serveTunnel(Effect.never, settings.layer);
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* settings.set({ enablePreviewTunnel: false });
    yield* Effect.promise(() => Promise.all([clientClosed, upstream.closed]));
  }),
);

/**
 * A port another process listens on (an echo server): not this server's, so a tunnel may reach it.
 * `closed` resolves once a connection to it closes.
 */
const childListener = Effect.acquireRelease(
  Effect.callback<{ readonly port: number; readonly child: NodeChildProcess.ChildProcess }>(
    (resume) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          "require('node:net').createServer((s) => { s.pipe(s); s.on('close', () => console.log('closed')) }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      child.stdout.once("data", (data) =>
        resume(Effect.succeed({ port: Number(String(data).trim()), child })),
      );
    },
  ),
  ({ child }) => Effect.sync(() => child.kill("SIGKILL")),
).pipe(
  Effect.map(({ port, child }) => ({
    port,
    closed: new Promise<void>((resolve) =>
      child.stdout?.on("data", (data) => String(data).includes("closed") && resolve()),
    ),
  })),
);

const SESSION = {
  sessionId: AuthSessionId.make("tunnel-test"),
  subject: "tunnel-test",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationReadScope, AuthTerminalOperateScope],
} as const;

/** The tunnel route behind an RTC "http" channel, as RtcSignaling serves it. */
const openChannel = Effect.fn("openChannel")(function* () {
  const settings = yield* makeSettings();
  const services = yield* Layer.build(
    Layer.mergeAll(
      // The route's request-time services are checked by `HttpRouter.serve`, not here.
      (
        PreviewTunnel.routeLayer as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>
      ).pipe(Layer.provideMerge(HttpRouter.layer)),
      PreviewTunnel.layer.pipe(Layer.provide(settings.layer)),
      Layer.mock(SessionStore.SessionStore, {
        cookieName: "t3_session",
        legacyCookieName: undefined,
        awaitInvalidation: () => Effect.never,
        currentGrant: () =>
          Effect.succeedSome({
            method: SESSION.method,
            scopes: SESSION.scopes,
            expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00Z"),
          }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () => Effect.succeed(SESSION),
      }),
      NodeServices.layer,
    ),
  );
  const server = yield* RtcHttpServer.make.pipe(Effect.provideContext(services));
  const frames = yield* Queue.unbounded<HttpChannelFrame>();
  const channel = new FakeChannel(frames);
  yield* Effect.forkScoped(server.serve(channel, SESSION), { startImmediately: true });
  return makeClient((bytes) => channel.deliver(bytes), frames);
});

const onLinux = HostProcess.Platform.defaultValue() === "linux";

it.effect.skipIf(!onLinux)("reads the ports this process listens on, live", () =>
  Effect.gen(function* () {
    const own = yield* listen(() => undefined);
    const other = yield* childListener;
    expect(yield* PreviewTunnel.listensInThisProcess(own.port)).toBe(true);
    expect(yield* PreviewTunnel.listensInThisProcess(other.port)).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!onLinux)(
  "over an RTC channel, refuses every port this process listens on before dialling",
  () =>
    Effect.gen(function* () {
      let dialled = 0;
      // Any listener here, such as MCP's or voice's, not just the port requests arrive on.
      const own = yield* listen((socket) => {
        dialled++;
        socket.destroy();
      });
      const other = yield* childListener;
      const client = yield* openChannel();
      const tunnel = (port: number) =>
        client.request({ m: "GET", p: `/api/preview/tunnel?port=${port}`, h: [], ws: true });

      const refused = yield* client.response(tunnel(own.port));
      expect(refused.status).toBe(403);
      expect(refused.headers.map(([name]) => name)).toContain(
        PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER,
      );
      expect(dialled).toBe(0);
      const id = tunnel(other.port);
      const opened = yield* client.take(id);
      expect(opened.type === "res" ? opened.head.s : opened.type).toBe(101);
      client.send(encodeWsData(id, false, false, Uint8Array.of(1, 2, 3)));
      let echoed = yield* client.take(id);
      while (echoed.type === "credit") echoed = yield* client.take(id);
      expect(echoed.type === "data" ? [...echoed.data] : echoed.type).toEqual([0, 1, 2, 3]);
    }),
);

it.effect.skipIf(!onLinux)(
  "over a direct connection, refuses every port this process listens on, not just its own",
  () =>
    Effect.gen(function* () {
      let dialled = 0;
      const own = yield* listen((socket) => {
        dialled++;
        socket.destroy();
      });
      const tunnel = yield* serveTunnel();
      const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${own.port}`);
      expect(yield* refusal(client)).toEqual({ status: 403, portRefused: true });
      expect(dialled).toBe(0);
    }),
);
