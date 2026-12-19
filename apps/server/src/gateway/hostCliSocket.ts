// The host CLI's way into a server under f10-gateway. The fence's network namespace hides Node's
// loopback listener from the host, but a pathname Unix socket crosses it. The socket serves the
// same router; its 0600 mode in a 0700 directory admits only this user.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the home into a short socket name synchronously.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hands Unix-socket connections to the Node HTTP server.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { loadUndici } from "../outboundHttp.ts";

/** `<runtime dir>/f10code/<sha256(home)[:16]>/server.sock`: short enough for `sun_path`. */
const hostCliSocketPath = (path: Path.Path, runtimeDir: string, baseDir: string) =>
  path.join(
    runtimeDir,
    "f10code",
    NodeCrypto.createHash("sha256").update(baseDir).digest("hex").slice(0, 16),
    "server.sock",
  );

/** The socket for `baseDir` in this user's runtime dir; none without one. */
export const resolveHostCliSocketPath = Effect.fn("HostCliSocket.resolvePath")(function* (
  baseDir: string,
) {
  const path = yield* Path.Path;
  const xdg = yield* Config.String("XDG_RUNTIME_DIR").pipe(Config.withDefault(""));
  const uid = yield* HostProcess.UserId;
  const runtimeDir = path.isAbsolute(xdg)
    ? xdg
    : uid === undefined
      ? undefined
      : `/run/user/${uid}`;
  return runtimeDir === undefined ? undefined : hostCliSocketPath(path, runtimeDir, baseDir);
});

/**
 * Serves `server`'s router on `socketPath` until the scope closes. The caller holds the server
 * ownership lock, so a socket left at the path belongs to a server that is gone.
 */
export const listen = Effect.fn("HostCliSocket.listen")(function* (
  server: NodeHttp.Server,
  socketPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.dirname(socketPath);
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  yield* fs.chmod(dir, 0o700);
  yield* fs.remove(socketPath, { force: true });
  yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, Error>((resume) => {
      const listener = NodeNet.createServer((socket) => server.emit("connection", socket));
      listener.once("error", (error) => resume(Effect.fail(error)));
      listener.listen(socketPath, () => resume(Effect.succeed(listener)));
    }),
    (listener) =>
      Effect.callback<void>((resume) => {
        listener.close(() => resume(Effect.void));
      }).pipe(Effect.andThen(fs.remove(socketPath, { force: true }).pipe(Effect.ignore))),
  );
  // The directory already keeps other users out between bind and chmod.
  yield* fs.chmod(socketPath, 0o600);
});

/** `fetch` that dials `socketPath` whatever the URL's host says. */
export const fetchViaSocket = (socketPath: string): typeof globalThis.fetch => {
  const undici = loadUndici();
  const dispatcher = new undici.Agent({ connect: { socketPath } });
  return ((input: string | URL | Request, init?: RequestInit) =>
    undici.fetch(input as string, {
      ...(init as object),
      dispatcher,
    })) as unknown as typeof globalThis.fetch;
};
