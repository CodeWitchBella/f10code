import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { encodeWsData, type HttpChannelFrame } from "@t3tools/shared/rtc/httpChannelFrames";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { FakeChannel, makeClient } from "../rtc/RtcHttpChannel.testkit.ts";
import * as RtcHttpServer from "../rtc/RtcHttpServer.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";
import { childListener, onLinux } from "./PreviewTunnel.testkit.ts";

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

/** The tunnel route behind an RTC "http" channel, as RtcSignaling serves it. */
const openChannel = Effect.fn("openChannel")(function* () {
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-tunnel-rtc-" })),
    Layer.provide(SqlitePersistence.layerMemory),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      // The route's request-time services are checked by `HttpRouter.serve`, not here.
      (
        PreviewTunnel.routeLayer as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>
      ).pipe(Layer.provideMerge(HttpRouter.layer)),
      PreviewTunnel.layer.pipe(
        Layer.provide(ServerSettings.layerTest({ enablePreviewTunnel: true })),
      ),
      layerAuth,
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  const session = yield* Context.get(services, EnvironmentAuth.EnvironmentAuth).issueSession({
    scopes: [AuthOrchestrationReadScope, AuthTerminalOperateScope],
  });
  const server = yield* RtcHttpServer.make.pipe(Effect.provideContext(services));
  const frames = yield* Queue.unbounded<HttpChannelFrame>();
  const channel = new FakeChannel(frames);
  yield* Effect.forkScoped(server.serve(channel, session), { startImmediately: true });
  return makeClient((bytes) => channel.deliver(bytes), frames);
});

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
