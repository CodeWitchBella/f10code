// The host CLI's way into a server under f10-gateway. The fence's network namespace hides Node's
// loopback listener from the host, but a pathname Unix socket crosses it. The socket serves the
// same router; its 0600 mode in a 0700 directory admits only this user.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the state dir into a short socket name synchronously.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hands Unix-socket connections to the Node HTTP server.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { loadUndici } from "../outboundHttp.ts";

/**
 * `<runtime dir>/f10code/<sha256(state dir)[:16]>/server.sock`: short enough for `sun_path`. Keyed
 * on Node's state dir, not the home: the implicit home's dev server (`dev`) and the live install
 * (`userdata`) share a home, and each must own its socket. Host commands read the path from the
 * runtime state, so they never derive it.
 */
const hostCliSocketPath = (path: Path.Path, runtimeDir: string, stateDir: string) =>
  path.join(
    runtimeDir,
    "f10code",
    NodeCrypto.createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, 16),
    "server.sock",
  );

/**
 * This user's runtime dir: `XDG_RUNTIME_DIR`, else `/run/user/<uid>`, whichever exists, is ours and
 * has mode 0700 (anything looser could let another user in between mkdir and chmod).
 */
export const resolveRuntimeDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  if (uid === undefined) return undefined;
  const xdg = yield* Config.String("XDG_RUNTIME_DIR").pipe(Config.withDefault(""));
  for (const runtimeDir of [xdg, `/run/user/${uid}`]) {
    if (!path.isAbsolute(runtimeDir)) continue;
    const info = yield* fs.stat(runtimeDir).pipe(Effect.option);
    if (
      Option.isSome(info) &&
      info.value.type === "Directory" &&
      Option.contains(info.value.uid, uid) &&
      (info.value.mode & 0o777) === 0o700
    ) {
      return runtimeDir;
    }
  }
  return undefined;
});

/** The socket for the server whose state lives in `stateDir`. None without a runtime dir. */
export const resolveHostCliSocketPath = Effect.fn("HostCliSocket.resolvePath")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  const runtimeDir = yield* resolveRuntimeDir;
  return runtimeDir === undefined ? undefined : hostCliSocketPath(path, runtimeDir, stateDir);
});

/** The host socket's path once it listens; servers record only a socket that works. */
export class HostCliSocketPath extends Context.Service<
  HostCliSocketPath,
  { readonly path: string | undefined }
>()("t3/gateway/hostCliSocket/HostCliSocketPath") {}

export class HostCliSocketInUseError extends Schema.TaggedError<HostCliSocketInUseError>()(
  "HostCliSocketInUseError",
  { socketPath: Schema.String },
) {
  override get message() {
    return `Another server already listens on ${this.socketPath}`;
  }
}

/** Something accepts connections on `socketPath`; a refused or missing socket is dead. */
const isListening = (socketPath: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed(true));
    });
    socket.once("error", () => resume(Effect.succeed(false)));
  });

/**
 * Serves `server`'s router on `socketPath` until the scope closes. The path is keyed on the state
 * dir whose ownership lock the caller holds, so a socket left there is this server's own from an
 * earlier run; it is removed only once nothing answers on it, and only while it is still ours.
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
  if (yield* isListening(socketPath)) return yield* new HostCliSocketInUseError({ socketPath });
  yield* fs.remove(socketPath, { force: true });
  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const listener = yield* Effect.callback<NodeNet.Server, Error>((resume) => {
        const listener = NodeNet.createServer((socket) => server.emit("connection", socket));
        listener.once("error", (error) => resume(Effect.fail(error)));
        listener.listen(socketPath, () => resume(Effect.succeed(listener)));
      });
      const ino = yield* fs.stat(socketPath).pipe(
        Effect.map((info) => info.ino),
        Effect.orElseSucceed(() => Option.none<bigint>()),
      );
      return { listener, ino };
    }),
    ({ listener, ino }) =>
      Effect.callback<void>((resume) => {
        listener.close(() => resume(Effect.void));
      }).pipe(
        Effect.andThen(fs.stat(socketPath)),
        Effect.flatMap((info) =>
          Option.isSome(ino) && Option.contains(info.ino, ino.value)
            ? fs.remove(socketPath, { force: true })
            : Effect.void,
        ),
        Effect.ignore,
      ),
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
