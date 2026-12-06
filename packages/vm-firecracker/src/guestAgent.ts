/**
 * The host side of the guest agent (`native/vm-agent`): one connection to Firecracker's vsock
 * socket per guest process, framed as the agent's `frame.rs` describes. Callers of `VmRuntime`
 * never see this.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

/** The guest port `t3-init` starts the agent on. */
export const GUEST_AGENT_PORT = 1024;
/** Must match `PROTOCOL_VERSION` in `native/vm-agent/src/frame.rs`. */
export const GUEST_AGENT_PROTOCOL = "1";

const Kind = {
  open: 1,
  stdin: 2,
  stdinEnd: 3,
  resize: 4,
  signal: 5,
  ping: 6,
  started: 0x81,
  stdout: 0x82,
  stderr: 0x83,
  exit: 0x84,
  error: 0x85,
  pong: 0x86,
} as const;

const MAX_PAYLOAD = 1 << 20;
const HEADER = 5;

export class GuestAgentError extends Schema.TaggedError<GuestAgentError>()("GuestAgentError", {
  reason: Schema.Literals(["connect", "refused", "protocol", "closed"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The VM's guest agent ${this.reason === "connect" ? "could not be reached" : `failed (${this.reason})`}${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

/** Where the agent listens: Firecracker's host-side vsock socket, or a plain Unix socket in tests. */
export interface GuestAgentTarget {
  readonly path: string;
  /** Sent as Firecracker's `CONNECT <port>` handshake; omitted for a plain socket. */
  readonly vsockPort?: number;
}

export interface Frame {
  readonly kind: number;
  readonly payload: Uint8Array;
}

export const encodeFrame = (kind: number, payload: Uint8Array = new Uint8Array()): Uint8Array => {
  const frame = new Uint8Array(HEADER + payload.length);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(1, payload.length);
  frame.set(payload, HEADER);
  return frame;
};

/** Accumulates bytes and yields whole frames; throws on a frame larger than the agent sends. */
export const makeFrameDecoder = () => {
  let buffer = new Uint8Array();
  return (chunk: Uint8Array): Frame[] => {
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    const frames: Frame[] = [];
    let offset = 0;
    while (joined.length - offset >= HEADER) {
      const length = new DataView(joined.buffer, offset + 1, 4).getUint32(0);
      if (length > MAX_PAYLOAD) throw new Error("guest agent frame too large");
      if (joined.length - offset - HEADER < length) break;
      frames.push({
        kind: joined[offset]!,
        payload: joined.slice(offset + HEADER, offset + HEADER + length),
      });
      offset += HEADER + length;
    }
    buffer = joined.slice(offset);
    return frames;
  };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const failure = (reason: GuestAgentError["reason"], detail?: string) => (cause: unknown) =>
  new GuestAgentError({ reason, detail, cause });

interface Connection {
  readonly send: (kind: number, payload?: Uint8Array) => Effect.Effect<void, GuestAgentError>;
  /** Fails with `closed` once the agent hangs up. */
  readonly next: Effect.Effect<Frame, GuestAgentError>;
}

const connect = Effect.fn("GuestAgent.connect")(function* (target: GuestAgentTarget) {
  const socket: Socket.Socket = yield* NodeSocket.makeNet({
    path: target.path,
    openTimeout: "1 second",
  });
  const reader = yield* socket.reader.pipe(Effect.mapError(failure("connect")));
  const writer = yield* socket.writer;
  const decode = makeFrameDecoder();
  const pending: Frame[] = [];
  const pull = reader.pull.pipe(
    Effect.map((chunks) =>
      chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk)),
    ),
  );
  if (target.vsockPort !== undefined) {
    yield* writer.write(`CONNECT ${target.vsockPort}\n`).pipe(Effect.mapError(failure("connect")));
    let answer = new Uint8Array();
    let end = -1;
    // Before the guest listens, Firecracker closes the connection without an answer.
    while (end < 0) {
      for (const chunk of yield* pull.pipe(Effect.mapError(failure("connect")))) {
        const joined = new Uint8Array(answer.length + chunk.length);
        joined.set(answer);
        joined.set(chunk, answer.length);
        answer = joined;
      }
      end = answer.indexOf(10);
      if (end < 0 && answer.length > 64) return yield* new GuestAgentError({ reason: "connect" });
    }
    if (!decoder.decode(answer.subarray(0, end)).startsWith("OK ")) {
      return yield* new GuestAgentError({ reason: "connect" });
    }
    pending.push(...decode(answer.subarray(end + 1)));
  }
  const next: Connection["next"] = Effect.gen(function* () {
    while (pending.length === 0) {
      const chunks = yield* pull.pipe(Effect.mapError(failure("closed")));
      for (const chunk of chunks) {
        const frames = yield* Effect.try({ try: () => decode(chunk), catch: failure("protocol") });
        pending.push(...frames);
      }
    }
    return pending.shift()!;
  });
  const connection: Connection = {
    send: (kind, payload) =>
      writer.write(encodeFrame(kind, payload)).pipe(Effect.mapError(failure("closed"))),
    next,
  };
  return connection;
});

/** The agent's protocol version, the first thing a boot asks for. */
export const ping = Effect.fn("GuestAgent.ping")(function* (target: GuestAgentTarget) {
  const connection = yield* connect(target);
  yield* connection.send(Kind.ping);
  const frame = yield* connection.next;
  if (frame.kind !== Kind.pong) return yield* new GuestAgentError({ reason: "protocol" });
  return decoder.decode(frame.payload);
}, Effect.scoped);

export type GuestSignal = "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";

export interface GuestExit {
  /** 255 when a signal ended the process or the connection dropped first, as with ssh. */
  readonly code: number;
  readonly signal: number | undefined;
}

export interface GuestAgentProcess {
  /** The process's pid, which is also its session id; undefined when it never started. */
  readonly session: Effect.Effect<number | undefined>;
  readonly stdout: Stream.Stream<Uint8Array, GuestAgentError>;
  /** Kept in a small buffer that drops the oldest output when nothing reads it. A PTY has none. */
  readonly stderr: Stream.Stream<Uint8Array, GuestAgentError>;
  readonly write: (data: Uint8Array) => Effect.Effect<void, GuestAgentError>;
  readonly endInput: Effect.Effect<void, GuestAgentError>;
  readonly resize: (cols: number, rows: number) => Effect.Effect<void, GuestAgentError>;
  /** Signals every process in the session. */
  readonly signal: (signal: GuestSignal) => Effect.Effect<void, GuestAgentError>;
  readonly exit: Effect.Effect<GuestExit>;
}

const OpenRequest = Schema.Struct({
  command: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
  cwd: Schema.String,
  pty: Schema.NullOr(Schema.Struct({ cols: Schema.Number, rows: Schema.Number })),
});
const encodeOpen = Schema.encodeEffect(Schema.fromJsonString(OpenRequest));

export interface GuestAgentOpen {
  readonly command: ReadonlyArray<string>;
  /** The process's whole environment: nothing is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly pty?: { readonly cols: number; readonly rows: number };
}

/**
 * Starts a guest process. Closing the scope closes the connection, which makes the agent end the
 * process's session (SIGHUP, then SIGKILL) unless it already exited.
 */
export const open = Effect.fn("GuestAgent.open")(function* (
  target: GuestAgentTarget,
  request: GuestAgentOpen,
): Effect.fn.Return<GuestAgentProcess, GuestAgentError, Scope.Scope> {
  const connection = yield* connect(target);
  const body = yield* encodeOpen({
    command: request.command,
    env: request.env,
    cwd: request.cwd,
    pty: request.pty ?? null,
  }).pipe(Effect.mapError(failure("protocol")));
  yield* connection.send(Kind.open, encoder.encode(body));
  const session = yield* Deferred.make<number | undefined>();
  const exit = yield* Deferred.make<GuestExit>();
  const stdout = yield* Queue.bounded<Uint8Array, GuestAgentError | Cause.Done>(64);
  const stderr = yield* Queue.sliding<Uint8Array, GuestAgentError | Cause.Done>(256);

  const route = Effect.gen(function* () {
    while (true) {
      const frame = yield* connection.next;
      switch (frame.kind) {
        case Kind.started:
          yield* Deferred.succeed(session, new DataView(frame.payload.buffer).getUint32(0));
          break;
        case Kind.stdout:
          yield* Queue.offer(stdout, frame.payload);
          break;
        case Kind.stderr:
          yield* Queue.offer(stderr, frame.payload);
          break;
        case Kind.exit: {
          const view = new DataView(frame.payload.buffer);
          const signal = frame.payload[4] ?? 0;
          return { code: view.getInt32(0), signal: signal === 0 ? undefined : signal };
        }
        case Kind.error:
          return yield* new GuestAgentError({
            reason: "refused",
            detail: decoder.decode(frame.payload),
          });
        default:
          return yield* new GuestAgentError({ reason: "protocol" });
      }
    }
  });
  yield* route.pipe(
    Effect.matchEffect({
      onSuccess: (result) =>
        Effect.all([Queue.end(stdout), Queue.end(stderr), Deferred.succeed(exit, result)]),
      onFailure: (error) =>
        Effect.all([
          // A dropped connection ends the output; anything else is the caller's error.
          error.reason === "closed" ? Queue.end(stdout) : Queue.fail(stdout, error),
          error.reason === "closed" ? Queue.end(stderr) : Queue.fail(stderr, error),
          Deferred.succeed(exit, { code: 255, signal: undefined }),
        ]),
    }),
    Effect.ensuring(Deferred.succeed(session, undefined)),
    Effect.forkScoped,
  );

  const resizePayload = (cols: number, rows: number) => {
    const payload = new Uint8Array(4);
    const view = new DataView(payload.buffer);
    view.setUint16(0, cols);
    view.setUint16(2, rows);
    return payload;
  };
  return {
    session: Deferred.await(session),
    stdout: Stream.fromQueue(stdout),
    stderr: Stream.fromQueue(stderr),
    write: (data) =>
      Effect.forEach(
        Array.from({ length: Math.ceil(data.length / MAX_PAYLOAD) }, (_, index) =>
          data.subarray(index * MAX_PAYLOAD, (index + 1) * MAX_PAYLOAD),
        ),
        (chunk) => connection.send(Kind.stdin, chunk),
        { discard: true },
      ),
    endInput: connection.send(Kind.stdinEnd),
    resize: (cols, rows) => connection.send(Kind.resize, resizePayload(cols, rows)),
    signal: (signal) => connection.send(Kind.signal, encoder.encode(signal)),
    exit: Deferred.await(exit),
  };
});
