import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as PlatformError from "effect/PlatformError";

/**
 * The desktop's backend runs under `f10-gateway` (design §8): the gateway starts Node with the
 * desktop's fds 4–7 untouched, a copy of the bootstrap it read from fd 3 (each Node it restarts
 * needs one) and its link on fd 8, and talks to Electron main over fd 9. Main
 * only relays the window's sealed signaling frames; it never opens one.
 */
const GATEWAY_LINK_FD = 8;
export const GATEWAY_PARENT_FD = 9;
const BOOTSTRAP_FD = 3;
const PASSED_FDS = "4,5,6,7";
const FLATPAK_GATEWAY_EXECUTABLE = "/app/libexec/f10-gateway/f10-gateway";
/** `vp run gateway` links the dev build (with `run --dev`) here. */
const DEV_GATEWAY_RELATIVE = "packages/host-files/gateway/result/bin/f10-gateway";

export interface GatewayLaunch {
  readonly binary: string;
  /** The gateway's own state; Node never gets a path to it. */
  readonly stateDir: string;
  readonly nodeStateDir: string;
  readonly dev: boolean;
}

export const resolveGatewayLaunch = (input: {
  readonly platform: NodeJS.Platform;
  readonly isDevelopment: boolean;
  readonly serverInFlatpakSandbox: boolean;
  readonly homeDirectory: string;
  readonly rootDir: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly join: (...segments: ReadonlyArray<string>) => string;
}): GatewayLaunch | null => {
  if (input.platform !== "linux") return null;
  const flatpakId = input.env.FLATPAK_ID?.trim();
  if (input.serverInFlatpakSandbox && flatpakId) {
    return {
      binary: FLATPAK_GATEWAY_EXECUTABLE,
      // Beside the app's data/ (Node's), not inside it: Landlock hides it from Node.
      stateDir: input.join(input.homeDirectory, ".var/app", flatpakId, "gateway"),
      nodeStateDir: input.stateDir,
      dev: false,
    };
  }
  if (!input.isDevelopment) return null;
  // The caller checks it exists: dev without `vp run gateway` keeps running Node alone.
  const binary =
    input.env.F10_GATEWAY_BIN?.trim() || input.join(input.rootDir, DEV_GATEWAY_RELATIVE);
  // As apps/server/scripts/dev.ts: the implicit home's dev state is `dev`, and its gateway must
  // not be the live install's.
  const implicitHome = input.stateDir === input.join(input.baseDir, "dev");
  return {
    binary,
    stateDir: input.join(input.baseDir, implicitHome ? "dev-gateway" : "gateway"),
    nodeStateDir: input.stateDir,
    dev: true,
  };
};

const GATEWAY_STATE_MAX_BYTES = 4 * 1024 * 1024;
const GatewayStateFile = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    settings: Schema.Struct({
      ntfyUrl: Schema.String,
      ntfyToken: Schema.RedactedFromValue(Schema.String),
      topicPrefix: Schema.String,
      webAppUrl: Schema.String,
      stunUrl: Schema.String,
    }),
  }),
);
const decodeGatewayStateFile = Schema.decodeUnknownEffect(GatewayStateFile);

/**
 * The remote access settings of the gateway at `stateDir`, or null when it has none. The gateway
 * tells no one its ntfy token, so copying it to another machine reads the gateway's own file. The
 * file also holds the environment's private keys: only these settings may leave this function, and
 * the token never goes to the window.
 */
export const readRemoteAccessSettings = Effect.fn("desktop.gateway.readRemoteAccessSettings")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = (yield* Path.Path).join(stateDir, "gateway.json");
    const info = yield* fs.stat(file);
    if (info.type !== "File" || info.size > GATEWAY_STATE_MAX_BYTES) {
      yield* Effect.logWarning("The gateway's settings file is not a file of the expected size.");
      return null;
    }
    const contents = yield* fs.readFileString(file);
    return yield* decodeGatewayStateFile(contents).pipe(
      Effect.map((state) => state.settings),
      // The decode error quotes the file, which holds the keys.
      Effect.catch(() =>
        Effect.logWarning("The gateway's settings file has an unknown format.").pipe(
          Effect.as(null),
        ),
      ),
    );
  },
  Effect.catch((error) =>
    error.reason._tag === "NotFound"
      ? Effect.succeed(null)
      : Effect.logWarning("Could not read the gateway's settings.", {
          reason: error.reason._tag,
        }).pipe(Effect.as(null)),
  ),
);

export const gatewayArgs = (
  launch: GatewayLaunch,
  node: { readonly executablePath: string; readonly args: ReadonlyArray<string> },
): ReadonlyArray<string> => [
  "run",
  ...(launch.dev ? ["--dev"] : []),
  "--parent-fd",
  String(GATEWAY_PARENT_FD),
  "--link-fd",
  String(GATEWAY_LINK_FD),
  "--bootstrap-fd",
  String(BOOTSTRAP_FD),
  "--pass-fd",
  PASSED_FDS,
  "--state",
  launch.stateDir,
  "--node-state",
  launch.nodeStateDir,
  "--",
  node.executablePath,
  ...node.args,
];

/** Parent-fd frames are `u32 BE len | JSON`, at most 16 KiB (the gateway's cap). */
export const MAX_PARENT_FRAME = 16 * 1024;

export const encodeParentFrame = (value: unknown): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify(value));
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length);
  frame.set(body, 4);
  return frame;
};

/** Splits a byte stream into frames; `null` when the gateway broke the framing. */
export const makeParentFrameReader = () => {
  let buffered = new Uint8Array(0);
  return (chunk: Uint8Array): ReadonlyArray<unknown> | null => {
    const next = new Uint8Array(buffered.length + chunk.length);
    next.set(buffered);
    next.set(chunk, buffered.length);
    buffered = next;
    const out: Array<unknown> = [];
    while (buffered.length >= 4) {
      const length = new DataView(buffered.buffer, buffered.byteOffset).getUint32(0);
      if (length > MAX_PARENT_FRAME) return null;
      if (buffered.length < 4 + length) break;
      try {
        out.push(JSON.parse(new TextDecoder().decode(buffered.subarray(4, 4 + length))));
      } catch {
        return null;
      }
      buffered = buffered.slice(4 + length);
    }
    return out;
  };
};

export const GatewayStatus = Schema.Struct({
  ev: Schema.Literal("status"),
  nodeReady: Schema.Boolean,
  remote: Schema.String,
  fence: Schema.String,
  warnings: Schema.Array(Schema.String),
});
export type GatewayStatus = typeof GatewayStatus.Type;

/** The gateway restarts Node, but each run dies before its HELLO (design §5.3). */
export const isNodeCrashLooping = (status: GatewayStatus): boolean =>
  !status.nodeReady && status.warnings.includes("node_crash_loop");

const BootstrapLink = Schema.Struct({
  env: Schema.String,
  sig: Schema.String,
  kem: Schema.String,
  code: Schema.String,
  mb: Schema.String,
});

const Reply = Schema.Struct({
  id: Schema.Number,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  link: Schema.optionalKey(BootstrapLink),
  error: Schema.optionalKey(Schema.String),
});

const decodeStatus = Schema.decodeUnknownOption(GatewayStatus);
const decodeReply = Schema.decodeUnknownOption(Reply);

export type GatewayBootstrapResult =
  | { readonly _tag: "Link"; readonly link: typeof BootstrapLink.Type }
  | { readonly _tag: "Refused"; readonly error: string };

/** The gateway answers a dropped offer with `null` after 15 s; this covers a lost reply. */
const SIGNAL_TIMEOUT = Duration.seconds(20);
const BOOTSTRAP_TIMEOUT = Duration.seconds(10);
/** Packaged builds load the window while the backend starts; its pairing waits as long as startup may. */
const BOOTSTRAP_READY_WAIT = Duration.minutes(3);

const settled = (status: Option.Option<GatewayStatus>) =>
  Option.exists(status, (now) => now.nodeReady || isNodeCrashLooping(now));

export class GatewayParentUnavailableError extends Schema.TaggedError<GatewayParentUnavailableError>()(
  "GatewayParentUnavailableError",
  {},
) {
  override get message(): string {
    return "The local environment's gateway is not running.";
  }
}

export interface GatewayParentSocket {
  readonly write: Sink.Sink<void, Uint8Array, never, PlatformError.PlatformError>;
  readonly read: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
}

interface Connection {
  readonly send: (frame: Uint8Array) => Effect.Effect<void>;
  readonly pending: Map<number, Deferred.Deferred<typeof Reply.Type | null>>;
}

export class DesktopGatewayParent extends Context.Service<
  DesktopGatewayParent,
  {
    /** One backend run's fd 9; ends with the run's scope. */
    readonly attach: (
      socket: GatewayParentSocket,
      onStatus?: (status: GatewayStatus) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** A sealed frame for `topic` (base64url, as on ntfy); the sealed answer, or null. */
    readonly signal: (
      topic: string,
      body: string,
    ) => Effect.Effect<string | null, GatewayParentUnavailableError>;
    readonly bootstrap: (
      label: string,
    ) => Effect.Effect<GatewayBootstrapResult, GatewayParentUnavailableError>;
    readonly status: Effect.Effect<Option.Option<GatewayStatus>>;
    readonly attached: Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/gateway/DesktopGateway/DesktopGatewayParent") {}

/** @public */
export const make = Effect.gen(function* () {
  const connection = yield* Ref.make(Option.none<Connection>());
  const status = yield* SubscriptionRef.make(Option.none<GatewayStatus>());
  let nextId = 1;

  const attach = Effect.fn("desktop.gateway.attach")(function* (
    socket: GatewayParentSocket,
    onStatus?: (status: GatewayStatus) => Effect.Effect<void>,
  ) {
    const outbox = yield* Queue.unbounded<Uint8Array>();
    const current: Connection = {
      send: (frame) => Queue.offer(outbox, frame).pipe(Effect.asVoid),
      pending: new Map(),
    };
    yield* Stream.fromQueue(outbox).pipe(
      Stream.run(socket.write),
      Effect.ignore({ log: "Warn" }),
      Effect.forkScoped,
    );
    const read = makeParentFrameReader();
    // Untraced: one call per frame from the gateway.
    const onMessage = Effect.fnUntraced(function* (message: unknown) {
      const event = decodeStatus(message);
      if (Option.isSome(event)) {
        yield* SubscriptionRef.set(status, event);
        return yield* onStatus?.(event.value) ?? Effect.void;
      }
      const reply = decodeReply(message);
      if (Option.isNone(reply)) return;
      const waiter = current.pending.get(reply.value.id);
      if (waiter === undefined) return;
      current.pending.delete(reply.value.id);
      yield* Deferred.succeed(waiter, reply.value);
    });
    yield* socket.read.pipe(
      Stream.runForEach((chunk) => {
        const messages = read(chunk);
        return messages === null
          ? Effect.fail("framing" as const)
          : Effect.forEach(messages, onMessage, { discard: true });
      }),
      Effect.ignore({ log: "Warn" }),
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Ref.update(connection, (now) =>
            Option.isSome(now) && now.value === current ? Option.none() : now,
          );
          for (const waiter of current.pending.values()) yield* Deferred.succeed(waiter, null);
          current.pending.clear();
          yield* SubscriptionRef.set(status, Option.none());
        }),
      ),
      Effect.forkScoped,
    );
    yield* Ref.set(connection, Option.some(current));
  });

  const request = Effect.fnUntraced(function* (
    payload: Record<string, unknown>,
    timeout: Duration.Duration,
  ) {
    const current = yield* Ref.get(connection);
    if (Option.isNone(current)) return yield* new GatewayParentUnavailableError();
    const id = nextId++;
    const frame = encodeParentFrame({ ...payload, id });
    // The gateway treats an oversized frame as a broken link and stops, taking Node with it.
    if (frame.length > 4 + MAX_PARENT_FRAME) return null;
    const waiter = yield* Deferred.make<typeof Reply.Type | null>();
    current.value.pending.set(id, waiter);
    yield* current.value.send(frame);
    return yield* Deferred.await(waiter).pipe(
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrNull),
      Effect.ensuring(Effect.sync(() => current.value.pending.delete(id))),
    );
  });

  return DesktopGatewayParent.of({
    attach,
    signal: Effect.fn("desktop.gateway.signal")(function* (topic, body) {
      const reply = yield* request({ op: "signal", topic, body }, SIGNAL_TIMEOUT);
      return typeof reply?.body === "string" ? reply.body : null;
    }),
    bootstrap: Effect.fn("desktop.gateway.bootstrap")(function* (label) {
      yield* SubscriptionRef.changes(status).pipe(
        Stream.filter(settled),
        Stream.runHead,
        Effect.timeoutOption(BOOTSTRAP_READY_WAIT),
      );
      const reply = yield* request({ op: "bootstrap", label }, BOOTSTRAP_TIMEOUT);
      if (reply?.link !== undefined) return { _tag: "Link", link: reply.link } as const;
      const error = reply?.error ?? "not_ready";
      const crashLooping = Option.exists(yield* SubscriptionRef.get(status), isNodeCrashLooping);
      return {
        _tag: "Refused",
        error: error === "not_ready" && crashLooping ? "node_crash_loop" : error,
      } as const;
    }),
    status: SubscriptionRef.get(status),
    attached: Ref.get(connection).pipe(Effect.map(Option.isSome)),
  });
});

export const layer = Layer.effect(DesktopGatewayParent, make);
