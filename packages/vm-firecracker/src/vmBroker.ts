/**
 * The client of the host VM broker (nix/f10-vm-launch/src/broker.rs), which starts a sandboxed
 * server's VM units and sets their slots' ACLs on the host. One connection per request: hello, one
 * JSON line each way, close; a watch runs until the client closes. Closing cancels no start or stop.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { COMPATIBLE_BROKER_PROTOCOLS } from "./launcher.ts";

const BROKER_SOCKET = "f10-vm-broker.sock";
const HELLO_TIMEOUT = "10 seconds";
// Its longest answer is a list of units; anything past this is not the broker.
const MAX_LINE = 1 << 20;

/**
 * The broker's socket, or why there is none. In a Flatpak it is in the app's runtime folder, which
 * Flatpak shares into the sandbox at the same path. The path is what names the peer: never its
 * SO_PEERCRED, which reads pid 0 and uid 65534 inside the sandbox. Outside one (a dev server in
 * sandbox mode) only `T3CODE_VM_BROKER_SOCKET` names it, so it never reaches the installed app's.
 */
export const brokerSocket = (
  environment: {
    readonly XDG_RUNTIME_DIR?: string | undefined;
    readonly FLATPAK_ID?: string | undefined;
    readonly T3CODE_VM_BROKER_SOCKET?: string | undefined;
  },
  inFlatpak: boolean,
): Result.Result<string, string> => {
  const explicit = environment.T3CODE_VM_BROKER_SOCKET;
  if (explicit !== undefined && explicit !== "") {
    return explicit.startsWith("/")
      ? Result.succeed(explicit)
      : Result.fail("T3CODE_VM_BROKER_SOCKET is not an absolute path.");
  }
  if (!inFlatpak) {
    return Result.fail(
      "Outside a Flatpak, a sandboxed server reaches a VM broker only through T3CODE_VM_BROKER_SOCKET, the socket of a broker installed for its own home.",
    );
  }
  const runtimeDir = environment.XDG_RUNTIME_DIR;
  if (runtimeDir === undefined || !runtimeDir.startsWith("/")) {
    return Result.fail("XDG_RUNTIME_DIR is not set.");
  }
  if (environment.FLATPAK_ID === undefined || environment.FLATPAK_ID === "") {
    return Result.fail("FLATPAK_ID is not set.");
  }
  return Result.succeed(`${runtimeDir}/app/${environment.FLATPAK_ID}/${BROKER_SOCKET}`);
};

export class VmBrokerError extends Schema.TaggedError<VmBrokerError>()("VmBrokerError", {
  op: Schema.String,
  /**
   * `unreachable`: no request reached the broker. `lost`: it hung up after the request without an
   * answer, so a start or stop may still have happened. `refused`: it answered with an error.
   */
  reason: Schema.Literals(["unreachable", "lost", "refused"]),
  /** The broker's exit code for a refusal, 64 to 79 (`broker.rs`, `main.rs`). */
  code: Schema.optional(Schema.Number),
  detail: Schema.String,
  /** A failed systemd call's or job's (codes 74 and 75). */
  method: Schema.optional(Schema.String),
  dbusError: Schema.optional(Schema.String),
  result: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The host VM broker's ${this.op} failed: ${this.detail}`;
  }
}

const BrokerUnitState = Schema.Struct({
  mainPid: Schema.Number,
  activeState: Schema.String,
  result: Schema.String,
  execMainStatus: Schema.Number,
});

const Hello = Schema.Struct({ type: Schema.Literal("hello"), protocol: Schema.Int });

const BrokerReply = Schema.Union([
  Schema.Struct({ type: Schema.Literal("done") }),
  Schema.Struct({ type: Schema.Literal("watching") }),
  Schema.Struct({
    type: Schema.Literal("units"),
    units: Schema.Array(Schema.Struct({ name: Schema.String, activeState: Schema.String })),
  }),
  Schema.Struct({ type: Schema.Literal("unit"), state: Schema.NullOr(BrokerUnitState) }),
  Schema.Struct({ type: Schema.Literal("changed"), state: BrokerUnitState }),
  Schema.Struct({ type: Schema.Literal("removed"), state: Schema.NullOr(BrokerUnitState) }),
  Schema.Struct({ type: Schema.Literal("slot"), slot: Schema.Int }),
  Schema.Struct({
    type: Schema.Literal("slots"),
    slots: Schema.Array(Schema.Struct({ unit: Schema.String, slot: Schema.Int })),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: Schema.Int,
    message: Schema.String,
    method: Schema.optionalKey(Schema.String),
    dbusError: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.String),
  }),
]);
export type BrokerReply = Exclude<typeof BrokerReply.Type, { readonly type: "error" }>;

const decodeHello = Schema.decodeUnknownEffect(Schema.fromJsonString(Hello));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(BrokerReply));
const encodeRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  ),
);

/** A request's `op` and keys; the client adds `protocol`. */
export type BrokerRequest = { readonly op: string } & Readonly<
  Record<string, string | number | boolean>
>;

export interface VmBrokerClient {
  /** Sends `request` on its own connection and returns the broker's answer. */
  readonly call: (request: BrokerRequest) => Effect.Effect<BrokerReply, VmBrokerError>;
  /** Sends `request` and keeps the connection open until the scope closes, as a watch needs. */
  readonly open: (
    request: BrokerRequest,
  ) => Effect.Effect<
    { readonly next: Effect.Effect<BrokerReply, VmBrokerError> },
    VmBrokerError,
    Scope.Scope
  >;
}

export const makeVmBroker = (location: Result.Result<string, string>): VmBrokerClient => {
  const open = Effect.fnUntraced(function* (request: BrokerRequest) {
    const failure =
      (reason: VmBrokerError["reason"], detail: string) =>
      (cause?: unknown): VmBrokerError =>
        new VmBrokerError({ op: request.op, reason, detail, cause });
    if (Result.isFailure(location)) return yield* failure("unreachable", location.failure)();
    const socket = location.success;
    const connection = yield* NodeSocket.makeNet({ path: socket, openTimeout: HELLO_TIMEOUT });
    const reader = yield* connection.reader.pipe(
      Effect.mapError(failure("unreachable", `Could not connect to ${socket}.`)),
    );
    const writer = yield* connection.writer;
    const decoder = new TextDecoder();
    let buffered = "";
    const nextLine = Effect.fn("VmBroker.nextLine")(function* (
      onClose: (cause: unknown) => VmBrokerError,
    ) {
      let end = buffered.indexOf("\n");
      while (end < 0) {
        if (buffered.length > MAX_LINE) return yield* onClose(new Error("Line too long"));
        for (const chunk of yield* reader.pull.pipe(Effect.mapError(onClose))) {
          buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        }
        end = buffered.indexOf("\n");
      }
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return line;
    });

    const hello = yield* nextLine(failure("unreachable", "It closed before its hello.")).pipe(
      Effect.timeoutOrElse({
        duration: HELLO_TIMEOUT,
        orElse: () => Effect.fail(failure("unreachable", "It sent no hello.")()),
      }),
      Effect.flatMap((line) =>
        decodeHello(line).pipe(Effect.mapError(failure("unreachable", "It sent no valid hello."))),
      ),
    );
    if (!COMPATIBLE_BROKER_PROTOCOLS.has(hello.protocol)) {
      return yield* failure(
        "unreachable",
        `It speaks protocol ${hello.protocol}, from another F10 Code version.`,
      )();
    }
    // Nothing follows the request: the broker ignores a half-close, and only the scope's close,
    // which hangs up, ends a watch.
    const line = yield* encodeRequest({ protocol: hello.protocol, ...request }).pipe(
      Effect.mapError(failure("unreachable", "The request could not be written.")),
    );
    yield* writer
      .write(`${line}\n`)
      .pipe(Effect.mapError(failure("lost", "The connection broke while sending.")));

    const next = nextLine(failure("lost", "It closed without an answer.")).pipe(
      Effect.flatMap((line) =>
        decodeReply(line).pipe(Effect.mapError(failure("lost", "It sent an invalid answer."))),
      ),
      Effect.filterOrFail(
        (reply): reply is BrokerReply => reply.type !== "error",
        (reply) =>
          reply.type === "error"
            ? new VmBrokerError({
                op: request.op,
                reason: "refused",
                code: reply.code,
                detail: reply.message,
                method: reply.method,
                dbusError: reply.dbusError,
                result: reply.result,
              })
            : failure("lost", "It sent an invalid answer.")(),
      ),
    );
    return { next };
  });

  return {
    call: (request) => Effect.scoped(Effect.flatMap(open(request), (opened) => opened.next)),
    open,
  };
};
