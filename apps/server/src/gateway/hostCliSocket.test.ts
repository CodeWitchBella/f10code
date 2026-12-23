// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain Node HTTP server stands in for the server's router.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A killed server process leaves a stale socket.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { viaHostSocket } from "../cli/runningServer.ts";
import {
  HostCliSocketInUseError,
  HostCliSocketPath,
  layerHttpServer,
  listen,
  resolveHostCliSocketPath,
} from "./hostCliSocket.ts";

it.layer(NodeServices.layer)("host CLI socket", (it) => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pathname Unix sockets and modes are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "a host command reaches the fenced server's router through the 0600 socket",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-host-socket-" });
        const socketPath = path.join(dir, "f10code", "home", "server.sock");
        const seen: Array<string | undefined> = [];
        const server = NodeHttp.createServer((request, response) => {
          seen.push(request.socket.remoteAddress);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ path: request.url, auth: request.headers.authorization }));
        });
        yield* listen(server, socketPath);
        assert.equal((yield* fs.stat(socketPath)).mode & 0o777, 0o600);
        assert.equal((yield* fs.stat(path.dirname(socketPath))).mode & 0o777, 0o700);
        // As `f10 project list` does: the recorded origin names the fence's loopback listener,
        // which the host can't reach; the request goes through the socket instead.
        const body = yield* HttpClient.get("http://127.0.0.1:49999/api/projects", {
          headers: { authorization: "Bearer cli" },
        }).pipe(
          Effect.flatMap((response) => response.json),
          viaHostSocket(socketPath),
          Effect.provide(FetchHttpClient.layer),
        );
        assert.deepEqual(body, { path: "/api/projects", auth: "Bearer cli" });
        // No IP: the server can't take it for a LAN or loopback caller.
        assert.deepEqual(seen, [undefined]);
      }).pipe(Effect.scoped),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Directory modes are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "opens the socket only in a runtime dir that is ours with mode 0700",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-runtime-dir-" });
        const resolve = resolveHostCliSocketPath("/home/u/.f10/userdata").pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { XDG_RUNTIME_DIR: dir } })),
          ),
          // No /run/user/<uid> fallback for this uid.
          Effect.provideService(HostProcess.UserId, process.getuid!()),
        );
        yield* fs.chmod(dir, 0o755);
        const loose = yield* resolve;
        assert.isTrue(loose === undefined || !loose.startsWith(dir));
        yield* fs.chmod(dir, 0o700);
        assert.match((yield* resolve) ?? "", /\/f10code\/[0-9a-f]{16}\/server\.sock$/);
        assert.isTrue(((yield* resolve) ?? "").startsWith(dir));
      }).pipe(Effect.scoped),
  );
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Directory modes are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "a dev server and the live install sharing a home get their own sockets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-runtime-dir-" });
        yield* fs.chmod(dir, 0o700);
        const resolve = (stateDir: string) =>
          resolveHostCliSocketPath(stateDir).pipe(
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { XDG_RUNTIME_DIR: dir } })),
            ),
            Effect.provideService(HostProcess.UserId, process.getuid!()),
          );
        const live = yield* resolve("/home/u/.f10/userdata");
        const dev = yield* resolve("/home/u/.f10/dev");
        assert.isDefined(live);
        assert.notEqual(live, dev);
      }).pipe(Effect.scoped),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pathname Unix sockets are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "never takes over a socket another server answers on, and replaces a dead one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-host-socket-" });
        const socketPath = path.join(dir, "f10code", "state", "server.sock");
        yield* fs.makeDirectory(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        yield* Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const listener = NodeNet.createServer((socket) => socket.end());
            listener.listen(socketPath, () => resume(Effect.succeed(listener)));
          }),
          (listener) =>
            Effect.callback<void>((resume) => {
              listener.close(() => resume(Effect.void));
            }),
        );
        const before = (yield* fs.stat(socketPath)).ino;
        const server = NodeHttp.createServer((_, response) => response.end("ours"));
        const taken = yield* listen(server, socketPath).pipe(Effect.scoped, Effect.exit);
        assert.isTrue(Exit.isFailure(taken));
        assert.isTrue(
          Exit.isFailure(taken) && String(taken.cause).includes(HostCliSocketInUseError.name),
        );
        assert.deepEqual((yield* fs.stat(socketPath)).ino, before);

        const stale = path.join(dir, "f10code", "stale", "server.sock");
        yield* fs.makeDirectory(path.dirname(stale), { recursive: true, mode: 0o700 });
        // A server that dies without unlinking (SIGKILL) leaves a socket nothing answers on.
        yield* Effect.callback<void>((resume) => {
          const child = NodeChildProcess.spawn(
            process.execPath,
            [
              "-e",
              "require('net').createServer().listen(process.argv[1], () => console.log('up'))",
              stale,
            ],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          child.stdout.once("data", () => child.kill("SIGKILL"));
          child.once("exit", () => resume(Effect.void));
        });
        assert.isTrue(yield* fs.exists(stale));
        yield* listen(server, stale);
        assert.equal((yield* fs.stat(stale)).mode & 0o777, 0o600);
      }).pipe(Effect.scoped),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pathname Unix sockets are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "a packaged server listens on its socket alone, and nowhere when it can't have one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-host-socket-" });
        const socketPath = path.join(dir, "f10code", "state", "server.sock");
        const serve = <E>(at: string | undefined, use: Effect.Effect<void, E>) => {
          const node = NodeHttp.createServer();
          return Effect.gen(function* () {
            const server = yield* HttpServer.HttpServer;
            yield* server.serve(Effect.succeed(HttpServerResponse.text("ours")));
            const { path } = yield* HostCliSocketPath;
            yield* use;
            return { path, address: node.address() };
          }).pipe(
            Effect.scoped,
            Effect.provide(layerHttpServer(() => node, { gracefulShutdownTimeout: 0 }, at)),
          );
        };
        const served = yield* serve(
          socketPath,
          Effect.gen(function* () {
            assert.equal((yield* fs.stat(socketPath)).mode & 0o777, 0o600);
            const answer = yield* HttpClient.get("http://f10-server.invalid/").pipe(
              Effect.flatMap((response) => response.text),
              viaHostSocket(socketPath),
              Effect.provide(FetchHttpClient.layer),
            );
            assert.equal(answer, "ours");
            // Another server's file at the path by the time this one stops.
            yield* fs.remove(socketPath);
            yield* fs.writeFileString(socketPath, "theirs");
          }),
        );
        assert.equal(served.path, socketPath);
        assert.isString(served.address);
        assert.equal(yield* fs.readFileString(socketPath), "theirs");

        const blocked = path.join(dir, "file");
        yield* fs.writeFileString(blocked, "");
        for (const at of [undefined, path.join(blocked, "server.sock")]) {
          assert.deepEqual(yield* serve(at, Effect.void), { path: undefined, address: null });
        }
      }).pipe(Effect.scoped),
  );
});
