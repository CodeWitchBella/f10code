/**
 * The host side of the guest agent (`native/vm-agent`): one connection to Firecracker's vsock
 * socket per guest process, framed as the agent's `frame.rs` describes. A detachable process
 * outlives its connection, so a restore's vsock reset doesn't end it. Callers of `VmRuntime` never
 * see this.
 */
import * as NodeNet from "node:net";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

/** The guest port `t3-vm-agent.service` starts the agent on. */
export const GUEST_AGENT_PORT = 1024;
/** Must match `PROTOCOL_VERSION` in `native/vm-agent/src/frame.rs`. */
export const GUEST_AGENT_PROTOCOL = "3";

const Kind = {
  open: 1,
  stdin: 2,
  stdinEnd: 3,
  resize: 4,
  signal: 5,
  ping: 6,
  attach: 7,
  end: 8,
  shutdown: 9,
  started: 0x81,
  stdout: 0x82,
  stderr: 0x83,
  exit: 0x84,
  error: 0x85,
  pong: 0x86,
  attached: 0x87,
} as const;

const MAX_PAYLOAD = 1 << 20;
/** A restore waits for it under its thread's lock. */
const REATTACH_TIMEOUT = Duration.seconds(5);
const HEADER = 5;
const CLOSE_GRACE = Duration.seconds(1);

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

const resizePayload = (cols: number, rows: number) => {
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, cols);
  view.setUint16(2, rows);
  return payload;
};

const exitOf = (payload: Uint8Array): GuestExit => {
  const signal = payload[4] ?? 0;
  return {
    code: new DataView(payload.buffer, payload.byteOffset).getInt32(0),
    signal: signal === 0 ? undefined : signal,
  };
};

const chunked = (data: Uint8Array) =>
  Array.from({ length: Math.ceil(data.length / MAX_PAYLOAD) }, (_, index) =>
    data.subarray(index * MAX_PAYLOAD, (index + 1) * MAX_PAYLOAD),
  );

const failure = (reason: GuestAgentError["reason"], detail?: string) => (cause: unknown) =>
  new GuestAgentError({ reason, detail, cause });

interface Connection {
  readonly send: (kind: number, payload?: Uint8Array) => Effect.Effect<void, GuestAgentError>;
  /** Fails with `closed` once the agent hangs up. */
  readonly next: Effect.Effect<Frame, GuestAgentError>;
}

/** Ends once what was sent is through, or soon after when the agent no longer reads. */
const openSocket = Effect.fn("GuestAgent.openSocket")(function* (path: string) {
  const connection = NodeNet.createConnection(path);
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      if (connection.connecting) connection.destroy();
      else connection.destroySoon();
      if (connection.writableLength === 0) return Effect.void;
      return Effect.sleep(CLOSE_GRACE).pipe(
        Effect.andThen(Effect.sync(() => connection.destroy())),
        Effect.forkDetach,
      );
    }),
  );
  yield* Effect.callback<void, Socket.SocketError>((resume) => {
    connection.once("connect", () => resume(Effect.void));
    connection.on("error", (cause) =>
      resume(
        Effect.fail(
          new Socket.SocketError({
            reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
          }),
        ),
      ),
    );
  });
  return connection;
});

const connect = Effect.fn("GuestAgent.connect")(function* (target: GuestAgentTarget) {
  const socket: Socket.Socket = yield* NodeSocket.fromDuplex(openSocket(target.path), {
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

const timePayload = (millis: number) => {
  const payload = new Uint8Array(8);
  new DataView(payload.buffer).setBigUint64(0, BigInt(millis));
  return payload;
};

/**
 * The agent's protocol version, the first thing a boot or restore asks for. It tells the guest the
 * host's time, which it uses when it can't read the host's clock itself (`clock.rs`).
 */
export const ping = Effect.fn("GuestAgent.ping")(function* (target: GuestAgentTarget) {
  const connection = yield* connect(target);
  yield* connection.send(Kind.ping, timePayload(yield* Clock.currentTimeMillis));
  const frame = yield* connection.next;
  if (frame.kind !== Kind.pong) return yield* new GuestAgentError({ reason: "protocol" });
  return decoder.decode(frame.payload);
}, Effect.scoped);

/** Asks the guest to reboot cleanly, which ends Firecracker; whether the agent took the request. */
export const shutDown = Effect.fn("GuestAgent.shutDown")(
  function* (target: GuestAgentTarget) {
    const connection = yield* connect(target);
    yield* connection.send(Kind.shutdown);
    // The agent answers by hanging up, or with an error frame.
    return yield* connection.next.pipe(
      Effect.as(false),
      Effect.catchTags({
        GuestAgentError: (error) => Effect.succeed(error.reason === "closed"),
      }),
    );
  },
  Effect.scoped,
  Effect.timeout("1 second"),
  Effect.orElseSucceed(() => false),
);

export type GuestSignal = "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";

export interface GuestExit {
  /** 255 when a signal ended the process or the connection dropped first. */
  readonly code: number;
  readonly signal: number | undefined;
  /** The connection dropped, or its VM stopped, before the process exited. */
  readonly lost?: true;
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
  detachable: Schema.Boolean,
});
const encodeOpen = Schema.encodeEffect(Schema.fromJsonString(OpenRequest));
const AttachRequest = Schema.Struct({
  session: Schema.Number,
  stdout: Schema.Number,
  stderr: Schema.Number,
});
const encodeAttach = Schema.encodeEffect(Schema.fromJsonString(AttachRequest));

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
    detachable: false,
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
        case Kind.exit:
          return exitOf(frame.payload);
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
          Deferred.succeed(exit, { code: 255, signal: undefined, lost: true }),
        ]),
    }),
    Effect.ensuring(Deferred.succeed(session, undefined)),
    Effect.forkScoped,
  );

  return {
    session: Deferred.await(session),
    stdout: Stream.fromQueue(stdout),
    stderr: Stream.fromQueue(stderr),
    write: (data) =>
      Effect.forEach(chunked(data), (chunk) => connection.send(Kind.stdin, chunk), {
        discard: true,
      }),
    endInput: connection.send(Kind.stdinEnd),
    resize: (cols, rows) => connection.send(Kind.resize, resizePayload(cols, rows)),
    signal: (signal) => connection.send(Kind.signal, encoder.encode(signal)),
    exit: Deferred.await(exit),
  };
});

/** As much as the agent keeps of each output stream; stdin written while detached is held too. */
const KEPT_INPUT = 4 << 20;

/**
 * A guest process that outlives its connection: the agent keeps it running when the connection
 * drops (a restore drops every one), and `reattach` carries it on a new one. Its output streams
 * and exit span every connection.
 */
export interface GuestAgentDetachable {
  readonly stdout: Stream.Stream<Uint8Array, GuestAgentError>;
  /** Kept in a small buffer that drops the oldest output when nothing reads it. */
  readonly stderr: Stream.Stream<Uint8Array, GuestAgentError>;
  /** Held while detached, and sent once reattached. */
  readonly write: (data: Uint8Array) => Effect.Effect<void>;
  readonly endInput: Effect.Effect<void>;
  /** Fails while detached. */
  readonly signal: (signal: GuestSignal) => Effect.Effect<void, GuestAgentError>;
  readonly exit: Effect.Effect<GuestExit>;
  readonly ended: Effect.Effect<boolean>;
  readonly attached: Effect.Effect<boolean>;
  /** Its session id in the guest; undefined until it started. */
  readonly session: Effect.Effect<number | undefined>;
  /** Drops its connection, leaving the process running in the guest, as a restore would. */
  readonly detach: Effect.Effect<void>;
  /**
   * Carries the process on a new connection to `target`, resending what either side missed.
   * Fails, and ends the process as lost, when the agent no longer has it.
   */
  readonly reattach: (target: GuestAgentTarget) => Effect.Effect<void, GuestAgentError>;
  /** Ends it as lost (code 255) without reaching the guest: its VM is gone. */
  readonly lose: Effect.Effect<void>;
}

/**
 * Starts a detachable guest process. Closing the scope ends its session in the guest when it is
 * attached; a detached one the host never reattaches, the agent ends itself.
 */
export const openDetachable = Effect.fn("GuestAgent.openDetachable")(function* (
  target: GuestAgentTarget,
  request: Omit<GuestAgentOpen, "pty">,
): Effect.fn.Return<GuestAgentDetachable, GuestAgentError, Scope.Scope> {
  const owner = yield* Effect.scope;
  const lock = Semaphore.makeUnsafe(1);
  const exit = yield* Deferred.make<GuestExit>();
  const stdout = yield* Queue.bounded<Uint8Array, GuestAgentError | Cause.Done>(64);
  const stderr = yield* Queue.sliding<Uint8Array, GuestAgentError | Cause.Done>(256);
  const received = { stdout: 0, stderr: 0 };
  // Every stdin byte written, and the tail of them a reattach may have to resend.
  const input = { total: 0, kept: [] as Uint8Array[], keptBytes: 0, ended: false };
  let session: number | undefined;
  let current: { readonly connection: Connection; readonly scope: Scope.Closeable } | undefined;

  const finish = (result: GuestExit, error?: GuestAgentError) =>
    Deferred.isDone(exit).pipe(
      Effect.flatMap((done) =>
        done
          ? Effect.void
          : Effect.all([
              error === undefined ? Queue.end(stdout) : Queue.fail(stdout, error),
              error === undefined ? Queue.end(stderr) : Queue.fail(stderr, error),
              Deferred.succeed(exit, result),
            ]),
      ),
    );
  const lost = { code: 255, signal: undefined, lost: true } satisfies GuestExit;
  const detach = Effect.suspend(() => {
    const closing = current;
    current = undefined;
    return closing === undefined ? Effect.void : Scope.close(closing.scope, Exit.void);
  });

  // Routes one connection's frames; a connection that drops without an exit only detaches.
  const route = Effect.fn("GuestAgent.routeDetachable")(
    function* (connection: Connection) {
      while (true) {
        const frame = yield* connection.next;
        switch (frame.kind) {
          case Kind.started:
            session = new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0);
            break;
          case Kind.stdout:
            received.stdout += frame.payload.length;
            yield* Queue.offer(stdout, frame.payload);
            break;
          case Kind.stderr:
            received.stderr += frame.payload.length;
            yield* Queue.offer(stderr, frame.payload);
            break;
          case Kind.exit:
            return yield* finish(exitOf(frame.payload));
          default:
            return yield* new GuestAgentError({ reason: "protocol" });
        }
      }
    },
    (effect, connection) =>
      effect.pipe(
        Effect.catch((error) =>
          error.reason === "closed" && session !== undefined
            ? Effect.void
            : finish(lost, error.reason === "closed" ? undefined : error),
        ),
        // Closed from the owner's scope: this fiber runs in the connection's.
        Effect.andThen(
          Effect.suspend(() =>
            current?.connection === connection
              ? detach.pipe(lock.withPermit, Effect.forkIn(owner), Effect.asVoid)
              : Effect.void,
          ),
        ),
      ),
  );

  const carry = Effect.fnUntraced(function* (connection: Connection, scope: Scope.Closeable) {
    current = { connection, scope };
    yield* route(connection).pipe(Effect.forkIn(scope));
  });

  const keep = (data: Uint8Array) => {
    input.total += data.length;
    input.kept.push(data);
    input.keptBytes += data.length;
    while (input.keptBytes - (input.kept[0]?.length ?? 0) >= KEPT_INPUT) {
      input.keptBytes -= input.kept.shift()!.length;
    }
  };
  // The bytes after the agent's `count`, or undefined when they are no longer kept.
  const unsent = (count: number) => {
    const missing = input.total - count;
    if (missing < 0 || missing > input.keptBytes) return undefined;
    const all = new Uint8Array(input.keptBytes);
    let offset = 0;
    for (const chunk of input.kept) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    return all.subarray(all.length - missing);
  };

  const firstScope = yield* Scope.make();
  const first = yield* connect(target).pipe(
    Scope.provide(firstScope),
    Effect.tapError(() => Scope.close(firstScope, Exit.void)),
  );
  const body = yield* encodeOpen({
    command: request.command,
    env: request.env,
    cwd: request.cwd,
    pty: null,
    detachable: true,
  }).pipe(Effect.mapError(failure("protocol")));
  yield* first.send(Kind.open, encoder.encode(body));
  yield* carry(first, firstScope);

  // Detached first: a write that a silent guest doesn't take would keep the lock.
  const loseAfter = (last: Effect.Effect<void>) =>
    detach.pipe(
      Effect.andThen(
        last.pipe(Effect.andThen(detach), Effect.andThen(finish(lost)), lock.withPermit),
      ),
    );
  const lose = loseAfter(Effect.void);
  // Also when its program stopped reading: then the guest doesn't take this either, and waiting on
  // would hold the VM.
  const atMostGrace = (effect: Effect.Effect<void, GuestAgentError>) =>
    effect.pipe(Effect.interruptible, Effect.timeout(CLOSE_GRACE), Effect.ignore);
  const endSession = Effect.gen(function* () {
    const connection = current?.connection;
    if (connection !== undefined && !(yield* Deferred.isDone(exit))) {
      yield* connection.send(Kind.end);
    }
  });
  // Again once the lock is free: a reattach that had it may have connected the program meanwhile.
  yield* Effect.addFinalizer(() =>
    atMostGrace(endSession.pipe(lock.withPermit)).pipe(
      Effect.andThen(loseAfter(atMostGrace(endSession))),
    ),
  );

  const send = (kind: number, payload?: Uint8Array) =>
    Effect.suspend(() =>
      current === undefined
        ? Effect.fail(new GuestAgentError({ reason: "closed" }))
        : current.connection.send(kind, payload),
    );

  return {
    stdout: Stream.fromQueue(stdout),
    stderr: Stream.fromQueue(stderr),
    write: (data) =>
      Effect.suspend(() => {
        const copy = data.slice();
        keep(copy);
        // A byte the drop lost is resent by the next reattach.
        return Effect.forEach(chunked(copy), (chunk) => send(Kind.stdin, chunk), {
          discard: true,
        }).pipe(Effect.ignore);
      }).pipe(lock.withPermit),
    endInput: Effect.suspend(() => {
      input.ended = true;
      return send(Kind.stdinEnd).pipe(Effect.ignore);
    }).pipe(lock.withPermit),
    signal: (signal) => send(Kind.signal, encoder.encode(signal)),
    exit: Deferred.await(exit),
    ended: Deferred.isDone(exit),
    attached: Effect.sync(() => current !== undefined),
    session: Effect.sync(() => session),
    detach: detach.pipe(lock.withPermit),
    reattach: Effect.fn("GuestAgent.reattach")(
      function* (next: GuestAgentTarget) {
        if (current !== undefined || (yield* Deferred.isDone(exit))) return;
        if (session === undefined) {
          yield* finish(lost);
          return yield* new GuestAgentError({ reason: "refused", detail: "never started" });
        }
        const scope = yield* Scope.make();
        const attachedOrLost = Effect.gen(function* () {
          const connection = yield* connect(next).pipe(Scope.provide(scope));
          const request = yield* encodeAttach({ session: session!, ...received }).pipe(
            Effect.mapError(failure("protocol")),
          );
          yield* connection.send(Kind.attach, encoder.encode(request));
          const answer = yield* connection.next;
          if (answer.kind === Kind.error) {
            yield* finish(lost);
            return yield* new GuestAgentError({
              reason: "refused",
              detail: decoder.decode(answer.payload),
            });
          }
          if (answer.kind !== Kind.attached) {
            return yield* new GuestAgentError({ reason: "protocol" });
          }
          const view = new DataView(answer.payload.buffer, answer.payload.byteOffset);
          const resend = unsent(Number(view.getBigUint64(0)));
          if (resend === undefined) {
            yield* connection.send(Kind.end).pipe(Effect.ignore);
            yield* finish(lost);
            return yield* new GuestAgentError({ reason: "refused", detail: "input lost" });
          }
          for (const chunk of chunked(resend)) yield* connection.send(Kind.stdin, chunk);
          if (input.ended) yield* connection.send(Kind.stdinEnd);
          yield* carry(connection, scope);
        });
        yield* attachedOrLost.pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      },
      (effect) =>
        effect.pipe(
          lock.withPermit,
          Effect.timeoutOrElse({
            duration: REATTACH_TIMEOUT,
            orElse: () =>
              Effect.fail(new GuestAgentError({ reason: "connect", detail: "no answer" })),
          }),
        ),
    ),
    lose,
  };
});
