import { expect, it } from "@effect/vitest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A real hub, on a port or a Unix socket.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type { DeviceHubTransport } from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import { openTransport } from "./hubSocket.ts";

// Built among layers that already hold a fetch client, as in the server, which would dial the port.
class Tunnel extends Context.Service<Tunnel, DeviceHubTransport>()(
  "t3/device/DeviceHubProxy.stream.test/Tunnel",
) {}

it.effect.each(["port", "socket"] as const)("proxies a hub on a %s over HTTP and WebSocket", (on) =>
  Effect.gen(function* () {
    const requests: Array<string | undefined> = [];
    const listener = NodeHttp.createServer((request, response) => {
      requests.push(request.headers.host, request.headers.authorization);
      response.setHeader("content-type", "application/json").end("{}");
    });
    const hub = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeWS.WebSocketServer({ server: listener })),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              for (const client of server.clients) client.terminate();
              listener.closeAllConnections();
              listener.close(() => resolve());
            }),
        ),
    );
    const path = yield* Path.Path;
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "hub-",
    });
    const socketPath = path.join(folder, "hub.sock");
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) =>
          on === "socket"
            ? listener.listen(socketPath, () => resolve())
            : listener.listen(0, "127.0.0.1", () => resolve()),
        ),
    );
    const address = listener.address();
    // On a socket the port only names the hub: a request that dials it fails.
    const hubHost = `127.0.0.1:${typeof address === "object" && address ? address.port : 65535}`;
    const transport =
      on === "socket"
        ? {
            transport: Context.get(
              yield* Layer.build(
                Layer.effect(Tunnel, openTransport(socketPath)).pipe(
                  Layer.provideMerge(FetchHttpClient.layer),
                ),
              ),
              Tunnel,
            ),
          }
        : {};
    const upstreamClosed = Promise.withResolvers<void>();
    hub.on("connection", (socket, request) => {
      requests.push(request.headers.host, request.headers.authorization);
      socket.once("close", upstreamClosed.resolve);
      socket.send(Uint8Array.of(0x83));
      socket.on("message", (data, binary) => socket.send(data, { binary }));
    });
    const invalidated = yield* Deferred.make<void>();
    const session = {
      sessionId: AuthSessionId.make("test"),
      subject: "test",
      method: "bearer-access-token",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const services = yield* Layer.build(
      HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true }).pipe(
        // The proxy's own client, instead of the one below that calls the server under test.
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(
          Layer.mock(SessionStore.SessionStore, {
            cookieName: "test",
            legacyCookieName: undefined,
            awaitInvalidation: () => Deferred.await(invalidated),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
            authenticateWebSocketUpgrade: () => Effect.succeed(session),
          } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
        ),
        Layer.provide(
          Layer.succeed(DeviceService.DeviceService, {
            currentReadiness: () =>
              Effect.succeed({
                hostId: LOCAL_DEVICE_HOST_ID,
                hub: { origin: `http://${hubHost}`, token: "hub-token", ...transport },
              }),
          } as DeviceService.DeviceService["Service"]),
        ),
      ),
    );
    const origin = HttpServer.formatAddress(
      Context.get(services, HttpServer.HttpServer).address,
    ).replace(/^http/, "ws");
    const listed = yield* Context.get(services, HttpClient.HttpClient).get(
      "/api/device-hub/api/devices",
    );
    expect(listed.status).toBe(200);
    const client = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/device-hub/vendor/serve-sim/helper/ws?device=test&wsTicket=test`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    client.binaryType = "arraybuffer";
    const frames: number[][] = [];
    const received = Promise.withResolvers<void>();
    client.addEventListener("error", () => received.reject(new Error("Proxy failed")));
    client.addEventListener("message", ({ data }) => {
      frames.push(Array.from(new Uint8Array(data as ArrayBuffer)));
      if (frames.length === 1) {
        client.send(Uint8Array.of(0x03, 1));
        client.send(Uint8Array.of(0x03, 2));
      } else if (frames.length === 3) received.resolve();
    });
    yield* Effect.promise(() => received.promise);
    expect(frames).toEqual([[0x83], [0x03, 1], [0x03, 2]]);
    expect(requests).toEqual([hubHost, "Bearer hub-token", hubHost, "Bearer hub-token"]);

    const closed = new Promise<void>((resolve) =>
      client.addEventListener("close", () => resolve(), { once: true }),
    );
    yield* Deferred.succeed(invalidated, undefined);
    yield* Effect.promise(() => Promise.all([closed, upstreamClosed.promise]));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("closes an upstream socket that is still connecting without an unhandled error", () =>
  Effect.gen(function* () {
    const dialed = Promise.withResolvers<NodeNet.Socket>();
    // Accepts the connection and never answers the WebSocket handshake.
    const hub = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve) => {
            const server = NodeNet.createServer((socket) => dialed.resolve(socket));
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    const address = hub.address();
    if (typeof address !== "object" || !address) throw new Error("Missing hub port");
    // Handshake headers, as Simlock's routes send, select the `ws` package over the global WebSocket.
    const upstream = yield* Socket.makeWebSocket(`ws://127.0.0.1:${address.port}`, {
      headers: { authorization: "Bearer test" },
    }).pipe(Effect.provide(DeviceHubProxy.upstreamWebSocketConstructor));
    const reading = yield* Effect.forkChild(
      Effect.scoped(Effect.flatMap(upstream.reader, ({ pull }) => pull)),
    );
    const connection = yield* Effect.promise(() => dialed.promise);
    const abandoned = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    connection.resume();
    yield* Fiber.interrupt(reading);
    yield* Effect.promise(() => abandoned);
  }),
);
