// Carries a remote desktop's preview traffic to this machine's loopback ports, one TCP
// connection per WebSocket. Raw bytes, so pages keep their own origin, HMR sockets and TLS.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import { RtcChannelRequest, upgradeTransport } from "../rtc/RtcChannelRequest.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const PREVIEW_TUNNEL_ROUTE = "/api/preview/tunnel";
/**
 * Marks a refusal about the port itself, so a client can tell "nothing listens there" from a proxy
 * in front of the environment answering 502 because the environment is down.
 */
export const PREVIEW_TUNNEL_PORT_REFUSED_HEADER = "x-t3-tunnel-port-refused";
/** Marks a refusal because the tunnel is switched off here, by the setting or by policy. */
export const PREVIEW_TUNNEL_DISABLED_HEADER = "x-t3-tunnel-disabled";

const CONNECT_TIMEOUT = "5 seconds";

export class PreviewTunnelPortRefusedError extends Schema.TaggedError<PreviewTunnelPortRefusedError>()(
  "PreviewTunnelPortRefusedError",
  { port: Schema.Number },
) {
  override get message(): string {
    return `Port ${this.port} is this T3 Code server's own port.`;
  }
}

export class PreviewTunnelDisabledError extends Schema.TaggedError<PreviewTunnelDisabledError>()(
  "PreviewTunnelDisabledError",
  {},
) {
  override get message(): string {
    return "The preview tunnel is turned off on this T3 Code server.";
  }
}

export class PreviewTunnelConnectError extends Schema.TaggedError<PreviewTunnelConnectError>()(
  "PreviewTunnelConnectError",
  { port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Nothing accepted a connection on loopback port ${this.port}.`;
  }
}

export class PreviewTunnel extends Context.Service<
  PreviewTunnel,
  {
    /** Connects to a loopback port. `ownPort`: this server listens there, so it is refused. */
    readonly connect: (input: {
      readonly port: number;
      readonly ownPort: boolean;
    }) => Effect.Effect<
      { readonly reader: Socket.Reader; readonly writer: Socket.Writer },
      PreviewTunnelDisabledError | PreviewTunnelPortRefusedError | PreviewTunnelConnectError,
      Scope.Scope
    >;
    /**
     * Subscribes now, before `connect` reads the setting, so a switch-off during dialling isn't
     * missed. The returned effect completes once the tunnel is switched off.
     */
    readonly watchTurnedOff: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  }
>()("t3/preview/PreviewTunnel") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  const managedPolicy = serverSettings.managedPolicy;
  const allowedBy = (settings: { readonly enablePreviewTunnel: boolean }) =>
    allowsPreviewTunnel({ settings, managedPolicy });
  // Unreadable settings fail closed: the tunnel is raw TCP into the host.
  const enabled = serverSettings.getSettings.pipe(
    Effect.map(allowedBy),
    Effect.orElseSucceed(() => false),
  );
  const watchTurnedOff = serverSettings.subscribeChanges.pipe(
    Effect.map((changes) =>
      changes.pipe(
        Stream.filter((settings) => !allowedBy(settings)),
        Stream.runHead,
        // A change stream that ends without switching the tunnel off never does.
        Effect.flatMap((change) => (Option.isSome(change) ? Effect.void : Effect.never)),
      ),
    ),
  );

  const dial = Effect.fnUntraced(function* (host: string, port: number) {
    const socket = yield* NodeSocket.makeNet({ host, port, openTimeout: CONNECT_TIMEOUT });
    return { reader: yield* socket.reader, writer: yield* socket.writer };
  });

  const connect: PreviewTunnel["Service"]["connect"] = Effect.fn("PreviewTunnel.connect")(
    function* ({ port, ownPort }) {
      yield* Effect.annotateCurrentSpan({ port });
      if (!(yield* enabled)) return yield* new PreviewTunnelDisabledError();
      // Tunnelling to this server would hand the page an unauthenticated loopback client.
      if (ownPort) {
        return yield* new PreviewTunnelPortRefusedError({ port });
      }
      return yield* dial("127.0.0.1", port).pipe(
        Effect.catch(() => dial("::1", port)),
        Effect.mapError((cause) => new PreviewTunnelConnectError({ port, cause })),
      );
    },
  );

  return PreviewTunnel.of({ connect, watchTurnedOff });
});

export const layer = Layer.effect(PreviewTunnel, make);

/**
 * Effect's WebSocket writer never waits for its send buffer, so a slow client would queue a whole
 * response in memory; the pump waits for the transport below this instead.
 */
const SEND_HIGH_WATER_BYTES = 1024 * 1024;

const LISTEN_STATE = "0A";

/**
 * Whether this process has a TCP listener on `port`, read live from /proc. An RTC request has no
 * arrival port to compare, and any listener here (a preview of this app, say) may trust a loopback
 * client. Unreadable counts as yes.
 */
export const listensInThisProcess = Effect.fn("PreviewTunnel.listensInThisProcess")(function* (
  port: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const tables = yield* Effect.forEach(["/proc/self/net/tcp", "/proc/self/net/tcp6"], (table) =>
    fs.readFileString(table).pipe(Effect.option),
  );
  if (tables.every(Option.isNone)) return true;
  const inodes = new Set<string>();
  for (const table of tables) {
    for (const line of Option.getOrElse(table, () => "")
      .split("\n")
      .slice(1)) {
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      const fields = line.trim().split(/\s+/);
      const local = fields[1];
      if (fields[3] !== LISTEN_STATE || local === undefined || fields[9] === undefined) continue;
      if (Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16) === port) {
        inodes.add(`socket:[${fields[9]}]`);
      }
    }
  }
  if (inodes.size === 0) return false;
  const descriptors = yield* fs.readDirectory("/proc/self/fd").pipe(Effect.option);
  if (Option.isNone(descriptors)) return true;
  const targets = yield* Effect.forEach(
    descriptors.value,
    (fd) => fs.readLink(`/proc/self/fd/${fd}`).pipe(Effect.orElseSucceed(() => "")),
    { concurrency: 16 },
  );
  return targets.some((target) => inodes.has(target));
});

const pump =
  /* Runs for the life of the connection; a span per direction adds no diagnostic value. */
  Effect.fnUntraced(function* (
    reader: Socket.Reader,
    writer: Socket.Writer,
    backpressure: Effect.Effect<void> = Effect.void,
  ) {
    while (true) {
      yield* writer.writeAll(yield* reader.pull);
      yield* backpressure;
    }
  });

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const port = Number(Option.getOrUndefined(url)?.searchParams.get("port") ?? Number.NaN);
  if (
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const sessions = yield* SessionStore.SessionStore;
  const tunnel = yield* PreviewTunnel;
  const transport = yield* upgradeTransport(request);
  const arrivedOn =
    (yield* RtcChannelRequest) === undefined
      ? NodeHttpServerRequest.toIncomingMessage(request).socket.localPort
      : undefined;
  // Off Linux only the arrival port is known: the HTTP server, MCP and voice included, is the one
  // listener here that trusts a loopback client. An RTC request (Linux only) then refuses all.
  const ownPort =
    port === arrivedOn ||
    ((yield* HostProcess.Platform) === "linux"
      ? yield* listensInThisProcess(port)
      : arrivedOn === undefined);
  return yield* Effect.gen(function* () {
    const turnedOff = yield* tunnel.watchTurnedOff;
    // Dialled before the upgrade so a dead port fails the handshake instead of an open socket.
    const upstream = yield* tunnel.connect({ port, ownPort });
    const client = yield* request.upgrade;
    const clientReader = yield* client.reader;
    const clientWriter = yield* client.writer;
    // A tunnel is raw TCP into the host, so it closes with its session like the RPC socket.
    // So does switching the tunnel off.
    yield* Effect.raceFirst(
      Effect.raceFirst(
        pump(upstream.reader, clientWriter, transport.drained(SEND_HIGH_WATER_BYTES)),
        pump(clientReader, upstream.writer),
      ),
      Effect.raceFirst(
        sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
        turnedOff,
      ),
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      PreviewTunnelDisabledError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 403, headers: DISABLED_HEADERS }),
        ),
      PreviewTunnelPortRefusedError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 403, headers: PORT_REFUSED_HEADERS }),
        ),
      // Desktop dials a dead port to check for a shared machine, and intrusion filters block on 403.
      // Not 502: proxies such as Cloudflare swap an origin 502 for their own page.
      PreviewTunnelConnectError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 404, headers: PORT_REFUSED_HEADERS }),
        ),
    }),
  );
});

const PORT_REFUSED_HEADERS = { [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1" };
const DISABLED_HEADERS = { [PREVIEW_TUNNEL_DISABLED_HEADER]: "1" };

export const routeLayer = HttpRouter.add("GET", PREVIEW_TUNNEL_ROUTE, handler);
