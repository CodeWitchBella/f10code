import type * as Undici from "undici";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as Socket from "effect/socket/Socket";

import { resolveRuntimeDir } from "../gateway/hostCliSocket.ts";
import { loadUndici } from "../outboundHttp.ts";
import type { DeviceHubTransport } from "./DeviceHost.ts";

// `sun_path` holds 104 bytes on macOS and 108 on Linux, its NUL included.
const MAX_SOCKET_PATH_BYTES = 103;

export class HubSocketPathError extends Schema.TaggedError<HubSocketPathError>()(
  "HubSocketPathError",
  { socketPath: Schema.String },
) {
  override get message() {
    return `SSH can't use ${this.socketPath} as a socket: the path is too long or has a character SSH reads as syntax.`;
  }
}

/**
 * Where ssh puts one connection's end of the tunnel: a new folder only this user can enter, gone
 * with the scope. No file is there yet, and no other account can put one there.
 */
export const makeSocketPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* resolveRuntimeDir;
  const folder = yield* Effect.acquireRelease(
    fs.makeTempDirectory({
      ...(directory === undefined ? {} : { directory }),
      prefix: "f10-ssh-",
    }),
    (folder) => fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore),
  );
  const socketPath = path.join(folder, "hub.sock");
  // `-L` splits its argument at colons and expands `%` tokens, `${VAR}` and backslashes in it.
  if (/[:%$\\\s"]/u.test(socketPath) || Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES)
    return yield* new HubSocketPathError({ socketPath });
  return socketPath;
});

/** HTTP and WebSocket that dial `socketPath` whatever host a URL names. */
export const openTransport = Effect.fn("HubSocket.openTransport")(function* (socketPath: string) {
  const undici = loadUndici();
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new undici.Agent({ connect: { socketPath } })),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  const fetch = ((input: string | URL, init?: Undici.RequestInit) =>
    undici.fetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch;
  // Set on each request: the server's layers share one fetch client, and its own `fetch` would
  // send the hub's token to whichever process has that port here.
  const http = (yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))).pipe(
    HttpClient.transformResponse(Effect.provideService(FetchHttpClient.Fetch, fetch)),
  );
  const webSocket = ((url, options) => {
    const { protocols, headers } =
      typeof options === "string" || Array.isArray(options)
        ? { protocols: options, headers: undefined }
        : { protocols: options?.protocols, headers: options?.headers };
    return new undici.WebSocket(url, {
      dispatcher,
      ...(protocols === undefined ? {} : { protocols }),
      ...(headers === undefined ? {} : { headers: { ...headers } }),
    });
  }) as Socket.WebSocketConstructor["Service"];
  return { http, webSocket } satisfies DeviceHubTransport;
});

const openHubSocket = Effect.gen(function* () {
  const socketPath = yield* makeSocketPath;
  return { socketPath, transport: yield* openTransport(socketPath) };
});

/** A path for ssh to listen on and the clients that dial it. Tests swap it to answer without ssh. */
export const OpenHubSocket = Context.Reference<
  Effect.Effect<
    { readonly socketPath: string; readonly transport: DeviceHubTransport },
    Effect.Error<typeof openHubSocket>,
    Effect.Services<typeof openHubSocket>
  >
>("t3/device/hubSocket/OpenHubSocket", { defaultValue: () => openHubSocket });
