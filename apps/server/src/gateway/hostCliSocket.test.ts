// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain Node HTTP server stands in for the server's router.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { viaHostSocket } from "../cli/runningServer.ts";
import { listen, resolveHostCliSocketPath } from "./hostCliSocket.ts";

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
        const resolve = resolveHostCliSocketPath("/home/u/.f10").pipe(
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
});
