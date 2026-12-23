// The host CLI's way into a server under f10-gateway, and in packaged builds the only listener of
// that server: a pathname Unix socket crosses the fence's network namespace, which hides every TCP
// port from the host. Its 0600 mode in a 0700 directory admits only this user, but a request over
// it is no more trusted than one over the network: it has no peer address and must authenticate.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the state dir into a short socket name synchronously.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hands Unix-socket connections to the Node HTTP server.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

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

export class HostCliSocketNoRuntimeDirError extends Schema.TaggedError<HostCliSocketNoRuntimeDirError>()(
  "HostCliSocketNoRuntimeDirError",
  {},
) {
  override get message() {
    return "Neither XDG_RUNTIME_DIR nor /run/user/<uid> is a folder of this user with mode 0700";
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
 * Lets `bind` listen beside `socketPath`, then moves the socket there until the scope closes. The
 * caller holds the lock of the state dir the path is keyed on, so a dead socket there is its own.
 */
// Closing a listener makes libuv unlink the path it bound, whoever's socket is there by then, so
// that is never the public path.
const publish = Effect.fnUntraced(function* <A, E, R>(
  socketPath: string,
  bind: (path: string) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.dirname(socketPath);
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  yield* fs.chmod(dir, 0o700);
  if (yield* isListening(socketPath)) return yield* new HostCliSocketInUseError({ socketPath });
  const boundPath = `${socketPath}.new`;
  yield* fs.remove(boundPath, { force: true });
  const bound = yield* bind(boundPath);
  // The directory already keeps other users out between bind and chmod.
  yield* fs.chmod(boundPath, 0o600);
  const { ino } = yield* fs.stat(boundPath);
  yield* Effect.acquireRelease(fs.rename(boundPath, socketPath), () =>
    fs.stat(socketPath).pipe(
      Effect.flatMap((info) =>
        Option.isSome(ino) && Option.contains(info.ino, ino.value)
          ? fs.remove(socketPath, { force: true })
          : Effect.void,
      ),
      Effect.ignore,
    ),
  );
  return bound;
});

/** Serves `server`'s router on `socketPath` too, beside the port a dev server listens on. */
export const listen = Effect.fn("HostCliSocket.listen")(function* (
  server: NodeHttp.Server,
  socketPath: string,
) {
  yield* publish(socketPath, (path) =>
    Effect.acquireRelease(
      Effect.callback<NodeNet.Server, Error>((resume) => {
        const listener = NodeNet.createServer((socket) => server.emit("connection", socket));
        listener.once("error", (error) => resume(Effect.fail(error)));
        listener.listen(path, () => resume(Effect.succeed(listener)));
      }),
      (listener) =>
        Effect.callback<void>((resume) => {
          listener.close(() => resume(Effect.void));
        }),
    ),
  );
});

/**
 * The HTTP server of a packaged server under f10-gateway: it listens on `socketPath` and never on
 * TCP. Without a usable socket it listens nowhere. Clients still reach it through the gateway link,
 * which runs requests through the router in-process; only commands on this host can't.
 */
export const layerHttpServer = (
  createServer: () => NodeHttp.Server,
  options: Pick<NodeHttpServer.Options, "gracefulShutdownTimeout" | "websocket">,
  socketPath: string | undefined,
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const serve = Effect.gen(function* () {
        if (socketPath === undefined) return yield* new HostCliSocketNoRuntimeDirError();
        // Its own scope, so a socket that fails halfway leaves nothing listening.
        const scope = yield* Scope.fork(yield* Effect.scope);
        return yield* publish(socketPath, (path) =>
          NodeHttpServer.make(createServer, { ...options, path }),
        ).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
      });
      const server = yield* serve.pipe(
        Effect.tap(() => Effect.logInfo(`Listening on ${socketPath}`)),
        Effect.map((http) => ({ http, path: socketPath })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Commands on this host cannot reach the server", {
            socketPath,
            cause,
          }).pipe(
            Effect.as({
              http: HttpServer.make({
                address: NetAddress.unixPathAddress(""),
                serve: () => Effect.void,
              }),
              path: undefined,
            }),
          ),
        ),
      );
      return Context.make(HttpServer.HttpServer, server.http).pipe(
        Context.add(HostCliSocketPath, { path: server.path }),
      );
    }),
  ).pipe(Layer.provideMerge(NodeHttpServer.layerHttpServices));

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
