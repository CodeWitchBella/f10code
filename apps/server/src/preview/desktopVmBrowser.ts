// oxlint-disable effecttsgo/node-builtin-import -- One connection from the desktop, which it must open with a secret.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { DesktopBrowserChannel } from "./DesktopBrowserChannel.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";

const SECRET_TIMEOUT_MS = 5_000;

export class DesktopVmBrowserError extends Schema.TaggedError<DesktopVmBrowserError>()(
  "DesktopVmBrowserError",
  { reason: Schema.Literals(["sandbox", "launch"]), detail: Schema.String },
) {}

/**
 * A browser that the desktop runs for a VM's servers, in a Flatpak sandbox this server can't make.
 * It ends with the scope, or with this process.
 */
export const openDesktopVmBrowser = Effect.fn("DesktopVmBrowser.open")(function* (
  desktop: DesktopBrowserChannel["Service"],
  proxyPort: number,
) {
  // Said only on the pipe between this server and the desktop.
  const requestId = NodeCrypto.randomUUID();
  const failed = (detail: string) => new DesktopVmBrowserError({ reason: "launch", detail });
  const connected = yield* Deferred.make<NodeNet.Socket>();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ noDelay: true, pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.setTimeout(SECRET_TIMEOUT_MS, () => socket.destroy());
    const greet = () => {
      const said: Buffer | null = socket.read(requestId.length);
      if (said === null) return;
      socket.off("readable", greet);
      socket.setTimeout(0);
      if (said.toString("latin1") !== requestId) return void socket.destroy();
      server.close();
      Deferred.doneUnsafe(connected, Effect.succeed(socket));
    };
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.on("readable", greet);
  });
  server.maxConnections = 4;
  yield* Effect.acquireRelease(
    Effect.callback<void, DesktopVmBrowserError>((resume) => {
      server.once("error", (cause) => resume(Effect.fail(failed(cause.message))));
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        server.close();
        for (const socket of sockets) socket.destroy();
      }),
  );
  const { port: cdpPort } = server.address() as NodeNet.AddressInfo;
  const answer = yield* desktop
    .startVmBrowser({ requestId, cdpPort, proxyPort })
    .pipe(Effect.mapError(({ reason }) => failed(reason)));
  switch (answer.type) {
    case "vmBrowserInstalling": {
      const { downloadedBytes, totalBytes, unpacking } = answer;
      return yield* new PreviewBrowser.PreviewBrowserInstallingError({
        downloadedBytes,
        totalBytes,
        unpacking,
      });
    }
    case "vmBrowserFailed": {
      const { reason, detail } = answer;
      return yield* reason === "install"
        ? new PreviewBrowser.PreviewBrowserInstallError({ detail })
        : new DesktopVmBrowserError({ reason, detail });
    }
    case "vmBrowserStarted":
      break;
  }
  const socket = yield* Deferred.await(connected).pipe(
    Effect.timeoutOrElse({
      duration: SECRET_TIMEOUT_MS,
      orElse: () => Effect.fail(failed("the desktop app did not connect")),
    }),
  );
  return {
    output: EffectNodeStream.fromReadable<Uint8Array, DesktopVmBrowserError>({
      evaluate: () => socket,
      onError: (cause) => failed(String(cause)),
    }),
    write: (message: Uint8Array) =>
      Effect.callback<void, DesktopVmBrowserError>((resume) => {
        socket.write(message, (cause) =>
          resume(cause ? Effect.fail(failed(cause.message)) : Effect.void),
        );
      }),
  };
});
