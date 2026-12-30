// Node's end of the link to f10-gateway, its parent, which authenticates every device and opens a
// channel per data channel with the session's identity. Node serves `/ws` and the router as that
// identity, enforces its scopes, and can only narrow. A malformed frame or a lost link stops Node;
// the gateway restarts it.
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The link is an inherited Unix socket fd, a Node Duplex; Effect has no fd socket.
import type * as NodeStream from "node:stream";

import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { RTC_ENVIRONMENT_NAME_MAX_LENGTH } from "@t3tools/contracts/rtc";
import type { ScheduledTaskWebhookAddress } from "@t3tools/contracts/scheduledTask";
import {
  type DataChannelLike,
  DataChannelSocketError,
  DataChannelWebSocket,
} from "@t3tools/shared/rtc/dataChannelSocket";
import { clampLength } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { RtcHttpChannel } from "../rtc/RtcHttpChannel.ts";
import { rtcWsRequest } from "../rtc/RtcWsRequest.ts";
import * as ServerSettings from "../serverSettings.ts";
import { onShutdownSave } from "../shutdownSave.ts";
import { GatewayHookChannel } from "./GatewayHookChannel.ts";
import { runningGatewayIsOlder } from "./gatewayAge.ts";
import * as GatewayGuests from "./GatewayGuests.ts";
import * as GatewaySessions from "./GatewaySessions.ts";
import { makeGatewayUpdate } from "./gatewayUpdate.ts";
import {
  decodeGatewayFrame,
  encodeNodeFrame,
  type GatewayFrame,
  type Identity,
  KNOWN_FENCE_LEVELS,
  LINK_PROTOCOL,
  LinkFrameReader,
  isLinkProtocolError,
  LinkProtocolError,
  MAX_DATA_BYTES,
  type NodeFrame,
  type StageResult,
  T_GUESTS,
} from "./linkFrames.ts";

export class GatewayRequiredError extends Schema.TaggedError<GatewayRequiredError>()(
  "GatewayRequiredError",
  {},
) {
  override get message() {
    return "This server must be started by f10-gateway. Start F10 through f10-gateway (reinstall the service).";
  }
}

/**
 * Packaged Linux builds refuse to serve without a gateway, so nothing reaches Node unauthenticated
 * by the gateway; dev builds and other platforms (no gateway there) serve without one.
 */
export const requireGateway = (input: {
  readonly packaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly fd: number | undefined;
}): Effect.Effect<void, GatewayRequiredError> =>
  input.packaged && input.platform === "linux" && input.fd === undefined
    ? Effect.fail(new GatewayRequiredError({}))
    : Effect.void;

/** Serves an "rpc" channel's `rtcWsRequest` through `/ws` until its socket closes. */
export type ServeRpc = (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<void>;

export class GatewayLink extends Context.Service<
  GatewayLink,
  {
    /** Whether a gateway started this process; under one, Node takes no outside callers itself. */
    readonly linked: boolean;
    /**
     * Where webhook senders reach this server: null while the gateway's listener is closed,
     * undefined without a gateway, where they use the server's own address.
     */
    readonly webhooks: SubscriptionRef.SubscriptionRef<ScheduledTaskWebhookAddress | undefined>;
    /**
     * Whether the gateway is older than this server's release and won't be replaced unless
     * someone runs the installer. It can't always tell itself: an unsigned one knows no release.
     */
    readonly gatewayOutdated: Effect.Effect<boolean>;
    /**
     * Serves the gateway's channels until the scope closes: "rpc" through `serveRpc`, "http"
     * and "hook" through the caller's `RtcHttpChannel` and `GatewayHookChannel`. Without a link it
     * serves nothing.
     */
    readonly run: (serveRpc: ServeRpc) => Effect.Effect<never, never, Scope.Scope>;
  }
>()("t3/gateway/GatewayLink") {}

/**
 * A channel with more unacknowledged bytes than this is closed; the gateway queues as much
 * (`MAX_OVERFLOW`). Senders pause far below it, but small frames (response heads, credit, resets)
 * go out regardless, and a client that acknowledges nothing can cause any number of them.
 */
const MAX_UNCREDITED_BYTES = 2 * 1024 * 1024;

/**
 * What a device's "rpc" sockets may queue together, while it takes nothing or while `/ws` doesn't
 * read them yet (it waits until the server accepts commands); past it the fullest connection
 * closes, and a client reconnects and resyncs. No answer may be larger than this: it
 * would close every connection that asks. The largest measured is a whole 11 MiB thread.
 */
const MAX_RPC_QUEUED_COST = 64 * 1024 * 1024;

const enforceRpcQueueLimit = (sockets: ReadonlySet<DataChannelWebSocket>) => {
  let total = 0;
  let fullest: DataChannelWebSocket | undefined;
  for (const socket of sockets) {
    total += socket.queuedCost;
    if (fullest === undefined || socket.queuedCost > fullest.queuedCost) fullest = socket;
  }
  if (total > MAX_RPC_QUEUED_COST) {
    fullest?.fail(new DataChannelSocketError({ reason: "queue_full" }), "queue full");
  }
};

/** The link's end of one data channel, as the W3C surface `DataChannelWebSocket` reads. */
class LinkChannel implements DataChannelLike {
  readyState: "open" | "closing" | "closed" = "open";
  private sent = 0;
  private credited = 0;
  private low = 0;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly link: Link;
  readonly chan: number;
  readonly peer: number;

  constructor(link: Link, chan: number, peer: number) {
    this.link = link;
    this.chan = chan;
    this.peer = peer;
  }

  /** Bytes sent minus CREDIT: what is still in the link or the gateway's buffers. */
  get bufferedAmount() {
    return this.sent - this.credited;
  }

  get bufferedAmountLowThreshold() {
    return this.low;
  }

  set bufferedAmountLowThreshold(value: number) {
    this.low = Math.max(0, Math.floor(value));
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const list = this.listeners.get(type);
    if (list === undefined) this.listeners.set(type, [listener]);
    else list.push(listener);
  }

  private emit(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  send(data: string | Uint8Array) {
    if (this.readyState !== "open") {
      throw new DOMException("The data channel is not open.", "InvalidStateError");
    }
    const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
    // Over one SCTP message the gateway would see a Node fault and restart Node.
    if (size > MAX_DATA_BYTES) throw new TypeError("The message exceeds the maximum message size.");
    if (this.bufferedAmount + size > MAX_UNCREDITED_BYTES) {
      this.close();
      throw new DOMException("The data channel's send buffer is full.", "OperationError");
    }
    this.link.write({ type: "data", chan: this.chan, data });
    this.sent += size;
  }

  close() {
    if (this.readyState !== "open") return;
    this.readyState = "closing";
    this.link.write({ type: "close", chan: this.chan });
    // `close` follows, never synchronously: DataChannelWebSocket finishes with its own code
    // right after calling this. The gateway may still send for it; that is dropped.
    queueMicrotask(() => this.end());
  }

  onData(data: string | Uint8Array) {
    if (this.readyState !== "open") return;
    // Binary data is a fresh copy from the codec, so its buffer holds exactly these bytes.
    this.emit("message", { data: typeof data === "string" ? data : data.buffer });
  }

  /** False when the gateway credits more than was sent. */
  onCredit(bytes: number): boolean {
    if (this.credited + bytes > this.sent) return false;
    const before = this.bufferedAmount;
    this.credited += bytes;
    if (before > this.low && this.bufferedAmount <= this.low) this.emit("bufferedamountlow");
    return true;
  }

  end() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.link.channels.delete(this.chan);
    this.emit("close");
  }
}

/** The gateway writes and syncs its state before it answers. */
const NARROWED_TIMEOUT = "10 seconds";

/** The socket and every open channel; frames are applied in order as they arrive. */
class Link {
  readonly channels = new Map<number, LinkChannel>();
  /** Narrowings the gateway has yet to answer, oldest first. */
  private readonly narrowings: Array<Deferred.Deferred<void, GatewaySessions.NarrowingError>> = [];
  private answersNarrowings = true;
  /** The gateway speaks protocol 3; an older one has no guests and faults on their frames. */
  takesGuests = false;
  private staging:
    | { readonly version: string; readonly answer: Deferred.Deferred<StageResult> }
    | undefined;
  private readonly socket: NodeStream.Duplex;
  private closed = false;

  constructor(socket: NodeStream.Duplex) {
    this.socket = socket;
  }

  write(frame: NodeFrame) {
    if (this.closed) return;
    this.socket.write(encodeNodeFrame(frame));
  }

  /**
   * Succeeds once the gateway answers that it applied and saved the narrowing; with one that never
   * answers, once it is sent.
   */
  narrow(
    narrowing: GatewaySessions.Narrowing,
  ): Effect.Effect<void, GatewaySessions.NarrowingError> {
    return Effect.suspend(() => {
      if (this.closed) return Effect.fail(new GatewaySessions.GatewayLinkClosedError({}));
      if ("shareId" in narrowing && !this.takesGuests) return Effect.void;
      this.write(narrowing);
      if (!this.answersNarrowings) return Effect.void;
      const answer = Deferred.makeUnsafe<void, GatewaySessions.NarrowingError>();
      this.narrowings.push(answer);
      return Deferred.await(answer).pipe(
        // The answer's place in the queue stays: later ones still match theirs.
        Effect.timeoutOrElse({
          duration: NARROWED_TIMEOUT,
          orElse: () =>
            Effect.fail(new GatewaySessions.GatewayRevocationUnsavedError({ reason: "no_answer" })),
        }),
      );
    });
  }

  /** The gateway speaks protocol 1. */
  expectNoAnswers() {
    this.answersNarrowings = false;
    for (const answer of this.narrowings.splice(0)) Deferred.doneUnsafe(answer, Effect.void);
  }

  /** False when nothing was asked. */
  onNarrowed(saved: boolean): boolean {
    const answer = this.narrowings.shift();
    if (answer === undefined) return false;
    Deferred.doneUnsafe(
      answer,
      saved
        ? Effect.void
        : Effect.fail(new GatewaySessions.GatewayRevocationUnsavedError({ reason: "not_saved" })),
    );
    return true;
  }

  /**
   * Names a release to the gateway, one at a time. No answer may follow: a gateway that installs it
   * stops Node first.
   */
  stage(version: string): Effect.Effect<StageResult> {
    return Effect.suspend(() => {
      const answer = Deferred.makeUnsafe<StageResult>();
      this.staging = { version, answer };
      this.write({ type: "stageUpdate", version });
      return Deferred.await(answer);
    });
  }

  onStageResult(result: StageResult) {
    if (this.staging?.version !== result.version) return;
    Deferred.doneUnsafe(this.staging.answer, Effect.succeed(result));
    this.staging = undefined;
  }

  /** Every channel closes like a revoke; nothing more is written. */
  shut() {
    if (this.closed) return;
    this.closed = true;
    for (const channel of this.channels.values()) channel.end();
    for (const answer of this.narrowings.splice(0)) {
      Deferred.doneUnsafe(answer, Effect.fail(new GatewaySessions.GatewayLinkClosedError({})));
    }
    this.socket.destroy();
  }
}

/** Why `run` stopped serving; the layer stops the server, the gateway restarts it. */
export type LinkEnd =
  | { readonly _tag: "Closed" }
  | { readonly _tag: "Fault"; readonly error: LinkProtocolError };

export interface GatewayLinkOptions {
  /** Packaged builds refuse a development gateway. */
  readonly packaged: boolean;
  readonly onEnd: (end: LinkEnd) => Effect.Effect<void>;
  /** Runs once with a gateway that takes signed releases: has it install this server's. */
  readonly updateGateway?: (
    stage: (version: string) => Effect.Effect<StageResult>,
  ) => Effect.Effect<void>;
  /** Whether a gateway that reports this version is older than this server's release. */
  readonly isOutdated?: (gatewayVersion: string) => Effect.Effect<boolean>;
}

const make = Effect.fn("GatewayLink.make")(function* (
  socket: NodeStream.Duplex,
  options: GatewayLinkOptions,
) {
  const sessions = yield* GatewaySessions.GatewaySessions;
  const guests = yield* GatewayGuests.GatewayGuests;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const settings = yield* ServerSettings.ServerSettingsService;
  const webhooks = yield* SubscriptionRef.make<ScheduledTaskWebhookAddress | undefined>(null);

  let gatewayOutdated = Effect.succeed(false);

  // Empty when unset: the gateway then names the environment after the host.
  const nameOf = (current: { readonly environmentName: string }) =>
    clampLength(current.environmentName.trim(), RTC_ENVIRONMENT_NAME_MAX_LENGTH);
  const environmentName = settings.getSettings.pipe(
    Effect.map(nameOf),
    Effect.orElseSucceed(() => ""),
  );

  const run = Effect.fn("GatewayLink.run")(function* (serveRpc: ServeRpc) {
    const httpChannel = yield* RtcHttpChannel;
    const hookChannel = yield* GatewayHookChannel;
    const serveFork = yield* FiberSet.makeRuntime<never>();
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const ended = yield* Deferred.make<LinkEnd>();
    const link = new Link(socket);
    // Before any frame: a session the gateway opens can always be revoked through the link.
    yield* sessions.attach((narrowing) => link.narrow(narrowing));
    yield* guests.attach((narrowing) => link.narrow(narrowing));
    const reader = new LinkFrameReader();
    let greeted = false;
    let compatible = true;
    let lastChan = 0;

    const rpcSockets = new Map<AuthSessionId, Set<DataChannelWebSocket>>();
    const rpcSocketsOf = (sessionId: AuthSessionId) => {
      const sockets = rpcSockets.get(sessionId) ?? new Set<DataChannelWebSocket>();
      rpcSockets.set(sessionId, sockets);
      return sockets;
    };

    const serveHook = (channel: LinkChannel) =>
      hookChannel.serve(channel).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logWarning("A webhook delivery ended with an error", { cause }),
        ),
        Effect.ensuring(Effect.sync(() => channel.close())),
      );

    const serveChannel = (
      channel: LinkChannel,
      open: Extract<GatewayFrame, { type: "open" }>,
      identity: Identity,
    ) => {
      const session = GatewaySessions.authenticatedSession(identity);
      const served =
        open.kind === "rpc"
          ? Effect.gen(function* () {
              // The desktop's own window keeps an unlimited queue, like a local `/ws` client.
              const sockets = identity.local ? undefined : rpcSocketsOf(identity.sessionId);
              const ws = new DataChannelWebSocket(
                channel,
                sockets === undefined ? {} : { onQueued: () => enforceRpcQueueLimit(sockets) },
              );
              sockets?.add(ws);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  ws.close();
                  sockets?.delete(ws);
                  if (sockets?.size === 0) rpcSockets.delete(identity.sessionId);
                }),
              );
              // A route that hasn't read the socket yet can't notice that it closed.
              const closedUnread = Effect.callback<void>((resume) => {
                const check = () => {
                  if (channel.readyState === "open" || ws.isRead) return;
                  resume(ws.failure === undefined ? Effect.void : Effect.die(ws.failure));
                };
                channel.addEventListener("close", check);
                check();
              });
              yield* Effect.raceFirst(
                serveRpc(rtcWsRequest(open.query, ws, session)),
                closedUnread,
              ).pipe(
                Effect.catchCause((cause) =>
                  ws.failure === undefined
                    ? Effect.failCause(cause)
                    : Effect.logWarning("Closed a device's connection", { cause: ws.failure }),
                ),
              );
            }).pipe(Effect.scoped)
          : httpChannel.serve(channel, session).pipe(Effect.scoped);
      // Revoked or expired in Node: the http channel's streams (upgrades, previews) end with it.
      return Effect.raceFirst(served, sessions.awaitInvalidation(identity.sessionId)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A gateway channel ended with an error", { kind: open.kind, cause }),
        ),
        Effect.ensuring(Effect.sync(() => channel.close())),
      );
    };

    const open = (frame: Extract<GatewayFrame, { type: "open" }>) => {
      if (frame.chan <= lastChan) throw new LinkProtocolError({ reason: "channel" });
      // The gateway opens nothing after an incompatible HELLO; one that does is broken.
      if (!compatible) throw new LinkProtocolError({ reason: "incompatible" });
      lastChan = frame.chan;
      const channel = new LinkChannel(link, frame.chan, frame.peer);
      link.channels.set(frame.chan, channel);
      const identity = frame.identity;
      if (frame.kind === "hook" && identity === undefined) {
        serveFork(serveHook(channel));
        return;
      }
      // The gateway never opens these; refusing here is a second line, not the authority.
      if (
        frame.kind === "hook" ||
        identity === undefined ||
        (identity.guest === undefined
          ? identity.scopes.length === 0
          : frame.kind !== "http" || !link.takesGuests)
      ) {
        return channel.close();
      }
      runSync(sessions.upsert(identity));
      serveFork(serveChannel(channel, frame, identity));
    };

    const apply = (frame: GatewayFrame) => {
      if (frame.type === "hello") {
        if (greeted) throw new LinkProtocolError({ reason: "order", frameType: 1 });
        greeted = true;
        if (frame.hello.dev && options.packaged) {
          throw new LinkProtocolError({ reason: "dev_gateway" });
        }
        if (!KNOWN_FENCE_LEVELS.includes(frame.hello.fence)) {
          runSync(
            Effect.logWarning("The gateway reports a fence level this server doesn't know", {
              fence: frame.hello.fence,
            }),
          );
        }
        const { proto, protoMax = proto } = frame.hello;
        if (protoMax < LINK_PROTOCOL.min || proto > LINK_PROTOCOL.max) {
          // The gateway sees no overlap either and opens nothing; Node stays up for the CLI.
          compatible = false;
          runSync(
            Effect.logWarning(
              `The gateway speaks another link protocol, so no device can connect. If you installed with install.sh, run \`f10 status\` on the host: it says what to do. If you installed the f10code-server package, only restart the server. In the Flatpak, restart F10 Code.`,
              { gatewayProtocol: protoMax },
            ),
          );
        } else if (protoMax >= 3) {
          link.takesGuests = true;
        } else {
          // It dropped every guest when it started.
          runSync(SubscriptionRef.set(guests.guests, []));
        }
        if (compatible && protoMax < 2) {
          link.expectNoAnswers();
          runSync(
            Effect.logWarning(
              `The gateway is older than this server. It works, but it doesn't say whether it could save that a device was revoked. To see how to update it, run \`f10 status\` on the host.`,
            ),
          );
        }
        // Also a gateway that shares no protocol: this is what ends the mismatch.
        if (frame.hello.takesUpdates === true && options.updateGateway !== undefined) {
          serveFork(options.updateGateway((version) => link.stage(version)));
        } else if (options.isOutdated !== undefined) {
          gatewayOutdated = runSync(Effect.cached(options.isOutdated(frame.hello.gateway)));
        }
        return;
      }
      if (!greeted) throw new LinkProtocolError({ reason: "order" });
      switch (frame.type) {
        case "open":
          return open(frame);
        case "data":
          return link.channels.get(frame.chan)?.onData(frame.data);
        case "credit": {
          const channel = link.channels.get(frame.chan);
          if (channel !== undefined && !channel.onCredit(frame.bytes)) {
            throw new LinkProtocolError({ reason: "credit" });
          }
          return;
        }
        case "close":
          return link.channels.get(frame.chan)?.end();
        case "closePeer":
          for (const channel of link.channels.values()) {
            if (channel.peer === frame.peer) channel.end();
          }
          return;
        case "sessions":
          return runSync(sessions.replace(frame.sessions));
        case "session":
          return runSync(sessions.upsert(frame.identity));
        case "revoked":
          return runSync(sessions.end(frame.sessionId));
        case "guests":
          if (!link.takesGuests) {
            throw new LinkProtocolError({ reason: "order", frameType: T_GUESTS });
          }
          return runSync(SubscriptionRef.set(guests.guests, frame.guests));
        case "narrowed":
          if (!link.onNarrowed(frame.saved)) throw new LinkProtocolError({ reason: "order" });
          return;
        case "stageResult":
          return link.onStageResult(frame.result);
        case "status":
          runSync(SubscriptionRef.set(webhooks, frame.status.webhooks ?? null));
          return runSync(Effect.logInfo("Gateway status", frame.status));
      }
    };

    const finish = (end: LinkEnd) => {
      link.shut();
      Deferred.doneUnsafe(ended, Effect.succeed(end));
    };

    socket.on("data", (chunk: Buffer) => {
      try {
        for (const raw of reader.push(chunk)) {
          apply(decodeGatewayFrame(raw.type, raw.chan, raw.payload));
        }
      } catch (error) {
        if (!isLinkProtocolError(error)) throw error;
        finish({ _tag: "Fault", error });
      }
    });
    const closed = () =>
      finish(
        reader.pending > 0
          ? { _tag: "Fault", error: new LinkProtocolError({ reason: "frame_length" }) }
          : { _tag: "Closed" },
      );
    socket.on("error", () => finish({ _tag: "Closed" }));
    // The gateway's end of the socket closing is the end of the link, half-open or not.
    socket.on("end", closed);
    socket.on("close", closed);
    yield* Effect.addFinalizer(() => Effect.sync(() => link.shut()));

    link.write({
      type: "hello",
      server: packageJson.version,
      op: ORCHESTRATION_PROTOCOL_VERSION,
      environmentId: yield* environment.getEnvironmentId,
      name: yield* environmentName,
    });

    yield* onShutdownSave(() => link.write({ type: "info", saving: true }));

    // Display name only: the gateway shows it in pairing links and status.
    yield* settings.streamChanges.pipe(
      Stream.map(nameOf),
      Stream.changes,
      Stream.runForEach((name) => Effect.sync(() => link.write({ type: "info", name }))),
      Effect.forkScoped,
    );

    const end = yield* Deferred.await(ended);
    if (end._tag === "Fault") {
      yield* Effect.logError("The gateway link broke its protocol; stopping", {
        reason: end.error.reason,
      });
    } else {
      yield* Effect.logWarning("The gateway link closed; stopping");
    }
    yield* options.onEnd(end);
    return yield* Effect.never;
  });

  return GatewayLink.of({
    linked: true,
    webhooks,
    gatewayOutdated: Effect.suspend(() => gatewayOutdated),
    run,
  });
});

const unlinked = Effect.map(
  SubscriptionRef.make<ScheduledTaskWebhookAddress | undefined>(undefined),
  (webhooks) =>
    GatewayLink.of({
      linked: false,
      webhooks,
      gatewayOutdated: Effect.succeed(false),
      run: Effect.fn("GatewayLink.run")(function* () {
        return yield* Effect.never;
      }),
    }),
);

/** A server without a gateway. */
export const layerUnlinked = Layer.effect(GatewayLink, unlinked);

/** A link over `socket`, for tests and the fake gateway. */
export const layerSocket = (socket: NodeStream.Duplex, options: GatewayLinkOptions) =>
  Layer.effect(GatewayLink, make(socket, options));

/** The fd F10_GATEWAY_FD named at startup; serves nothing without one (dev, non-Linux). */
export const layer = Layer.effect(
  GatewayLink,
  Effect.gen(function* () {
    const { gatewayFd, baseDir } = yield* ServerConfig.ServerConfig;
    if (gatewayFd === undefined) return yield* unlinked;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeNet.Socket({ fd: gatewayFd, readable: true, writable: true })),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    return yield* make(socket, {
      packaged: ServerConfig.packaged,
      // As a SIGTERM would: the server's shutdown path runs, then the gateway restarts it.
      onEnd: () => Effect.sync(() => void process.emit("SIGTERM")),
      updateGateway: yield* makeGatewayUpdate,
      isOutdated: (gatewayVersion) =>
        runningGatewayIsOlder({ baseDir, version: packageJson.version, gatewayVersion }).pipe(
          Effect.provide(context),
        ),
    });
  }),
);
