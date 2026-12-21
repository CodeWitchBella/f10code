/**
 * The client of the host VM broker (nix/f10-vm-launch/src/broker.rs), which starts a sandboxed
 * server's VM units and sets their slots' ACLs on the host. One connection per request: hello, one
 * JSON line each way, close; a watch runs until the client closes. Closing cancels no start or stop.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import type { VmBrokerStatus } from "@t3tools/contracts";
import { flatpakInfoName } from "@t3tools/shared/flatpakOverride";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { COMPATIBLE_BROKER_PROTOCOLS, FLATPAK_VM_DIRECTORY, LAUNCHER } from "./launcher.ts";

// In its own folder, the only one in the app's runtime dir the gateway's Flatpak fence lets Node
// connect into (`nix/f10-vm-launch/src/setup.rs` `SOCKET_DIR`).
const BROKER_SOCKET = "f10-vm-broker/broker.sock";
// Where brokers installed before that listened; reinstalling moves them.
const OLD_BROKER_SOCKET = "f10-vm-broker.sock";
const HELLO_TIMEOUT = "10 seconds";
// Its probe takes up to about 12 s: 2 s for the user manager, then 5 s for each launcher's probe.
const PROBE_TIMEOUT = "15 seconds";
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

/** Where a broker installed by an older F10 Code listens, beside the current socket's folder. */
export const oldBrokerSocket = (socket: Result.Result<string, string>): string | undefined =>
  Result.isSuccess(socket) && socket.success.endsWith(`/${BROKER_SOCKET}`)
    ? `${socket.success.slice(0, -BROKER_SOCKET.length)}${OLD_BROKER_SOCKET}`
    : undefined;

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
  /** The protocol of a broker from another F10 Code version, which this server doesn't speak. */
  protocol: Schema.optional(Schema.Number),
  /** Where a broker installed by an older F10 Code still listens, so installing again moves it. */
  oldSocket: Schema.optional(Schema.String),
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

/** A run of `f10-vm-launch probe`, by the broker on the host. `code` is null when a signal killed it. */
const LauncherRun = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("exited"),
    code: Schema.NullOr(Schema.Int),
    stdout: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("timedOut") }),
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
]);
export type LauncherRun = typeof LauncherRun.Type;

/** What the broker's `probe` found on the host, for the same availability checks a host server makes. */
const HostReport = Schema.Struct({
  type: Schema.Literal("host"),
  kvm: Schema.Boolean,
  /** The broker reached the user manager and had an answer. */
  userManager: Schema.Boolean,
  /** Every range in /etc/subuid and /etc/subgid, without their owners. */
  subidRanges: Schema.Array(Schema.Struct({ start: Schema.Int, count: Schema.Int })),
  /** The Flatpak's own launcher, beside the broker. */
  appLauncher: LauncherRun,
  /** Root's launcher, null when it can't be stat'ed; `probe` runs only when it is root's only. */
  systemLauncher: Schema.NullOr(
    Schema.Struct({
      file: Schema.Boolean,
      uid: Schema.Int,
      mode: Schema.Int,
      probe: Schema.NullOr(LauncherRun),
    }),
  ),
});
export type BrokerHostReport = typeof HostReport.Type;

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
  HostReport,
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

export const makeVmBroker = (
  location: Result.Result<string, string>,
  /** An older install's socket, checked when the current one can't be reached. */
  old?: { readonly socket: string; readonly exists: Effect.Effect<boolean> },
): VmBrokerClient => {
  const open = Effect.fnUntraced(function* (request: BrokerRequest) {
    const failure =
      (reason: VmBrokerError["reason"], detail: string) =>
      (cause?: unknown): VmBrokerError =>
        new VmBrokerError({ op: request.op, reason, detail, cause });
    if (Result.isFailure(location)) return yield* failure("unreachable", location.failure)();
    const socket = location.success;
    const connection = yield* NodeSocket.makeNet({ path: socket, openTimeout: HELLO_TIMEOUT });
    const reader = yield* connection.reader.pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          return yield* old !== undefined && (yield* old.exists)
            ? new VmBrokerError({
                op: request.op,
                reason: "unreachable",
                detail: `Could not connect to ${socket}: a broker from an older F10 Code version listens at ${old.socket}.`,
                oldSocket: old.socket,
                cause,
              })
            : failure("unreachable", `Could not connect to ${socket}.`)(cause);
        }),
      ),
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
      return yield* new VmBrokerError({
        op: request.op,
        reason: "unreachable",
        detail: `It speaks protocol ${hello.protocol}, from another F10 Code version.`,
        protocol: hello.protocol,
      });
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

/** What availability asks of a sandboxed server's broker, and the command that installs it. */
export interface VmBrokerHost {
  readonly probe: Effect.Effect<BrokerHostReport, VmBrokerError>;
  /** The command that installs it, or why there is none. */
  readonly installCommand: Result.Result<string, string>;
  /** Why the broker manages another home's VMs than this server's, when it does. */
  readonly otherHome?: string | undefined;
  /** Remove VM setup: it stops every VM, deletes this home's VM folder and uninstalls itself. */
  readonly removeSetup: Effect.Effect<void, VmBrokerError>;
}

/** The host's facts for VM availability, from the broker's `probe`. */
export const probeBrokerHost = (broker: VmBrokerClient) =>
  broker.call({ op: "probe" }).pipe(
    Effect.timeoutOrElse({
      duration: PROBE_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new VmBrokerError({ op: "probe", reason: "lost", detail: "It did not answer in time." }),
        ),
    }),
    Effect.filterOrFail(
      (reply) => reply.type === "host",
      () =>
        new VmBrokerError({ op: "probe", reason: "lost", detail: "It sent an invalid answer." }),
    ),
  );

/** Its `done` comes once the VMs and their folder are gone; it uninstalls itself after that. */
export const removeBrokerSetup = (broker: VmBrokerClient) =>
  broker.call({ op: "remove-setup" }).pipe(
    Effect.filterOrFail(
      (reply) => reply.type === "done",
      () =>
        new VmBrokerError({
          op: "remove-setup",
          reason: "lost",
          detail: "It sent an invalid answer.",
        }),
    ),
    Effect.asVoid,
  );

/**
 * The host command that installs the broker from this Flatpak's deploy folder, for the app and
 * branch the server runs (`/.flatpak-info`), or why there is none.
 */
export const brokerInstallCommand = (
  info: Result.Result<string, string> | undefined,
): Result.Result<string, string> => {
  if (info === undefined) {
    return Result.fail(
      "This server isn't in a Flatpak, so there is no install command: set T3CODE_VM_BROKER_SOCKET to a broker installed for its home.",
    );
  }
  if (Result.isFailure(info)) {
    return Result.fail(
      `Could not read /.flatpak-info (${info.failure}), so there is no install command.`,
    );
  }
  const flatpakInfo = info.success;
  const appId = flatpakInfoName(flatpakInfo, "Application", "name");
  const branch = flatpakInfoName(flatpakInfo, "Instance", "branch");
  if (appId === undefined || branch === undefined) {
    return Result.fail(
      "/.flatpak-info names no app id and branch to build the install command from.",
    );
  }
  const launcher = `files${FLATPAK_VM_DIRECTORY.replace(/^\/app/u, "")}/${LAUNCHER}`;
  return Result.succeed(
    `"$(flatpak info --show-location ${appId}//${branch})/${launcher}" broker install`,
  );
};

/** Why the broker can't be used, with the install command as the fix either way, when there is one. */
export const brokerProblem = (
  error: VmBrokerError,
  install: Result.Result<string, string>,
): VmBrokerStatus => ({
  problem:
    error.protocol === undefined && error.oldSocket === undefined ? "missing" : "other-version",
  ...(Result.isSuccess(install)
    ? { detail: error.message, fixCommand: install.success }
    : { detail: `${error.message} ${install.failure}` }),
});
