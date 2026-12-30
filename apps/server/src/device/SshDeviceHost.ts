import {
  type DeviceHostSummary,
  type SshDeviceHostConfig,
  DevicePlatformAvailability,
  DeviceToolVersions,
  deviceToolInstallMessage,
} from "@t3tools/contracts/device";
import { runSshCommand, baseSshArgs, resolveSshCommand } from "@t3tools/ssh/command";
import { appSshFiles, SshClientArgs } from "@t3tools/ssh/appIdentity";
import { SshCommandError } from "@t3tools/ssh/errors";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as Digest from "effect/crypto/Digest";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { SandboxMode } from "../sandboxMode.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import * as HubSocket from "./hubSocket.ts";
import { isLocalSshDeviceHost } from "./localSshDeviceHost.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const UNHEALTHY_PROBE_LIMIT = 3;
const FORWARDS_HELD = "t3-device-forwards-held";
// A silently lost link delivers no EOF to the host, and sshd keeps a connection whose command has
// exited until the client closes it. So the host counts 10-second ticks since the last heartbeat
// line and, after ssh here has given up (ServerAlive*), ends its own sshd connection ($PPID).
const TUNNEL_HEARTBEAT = Stream.tick("10 seconds").pipe(
  Stream.map(() => "\n"),
  Stream.encodeText,
);
const HOLD_TUNNEL =
  `trap n=0 USR1; n=0; echo ${FORWARDS_HELD}; exec 3<&0 >/dev/null 2>&1; ` +
  "(while read -r _ <&3; do kill -USR1 $$; done; kill $$) & " +
  "while [ $n -lt 6 ]; do sleep 10; n=$((n+1)); done; kill $!; kill $PPID";

/** The host bootstrap failed on a host identified as Windows. */
export class SshWindowsHostError extends Schema.TaggedError<SshWindowsHostError>()(
  "SshWindowsHostError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Connected over SSH, but this host runs Windows, and SSH device hosts currently need macOS or Linux. To use this machine's devices, run T3 Code on it and connect to that environment.";
  }
}
export const isSshWindowsHostError = Schema.is(SshWindowsHostError);

/** This server can't use the host, whatever its SSH answers. */
export class SshDeviceHostRefusedError extends Schema.TaggedError<SshDeviceHostRefusedError>()(
  "SshDeviceHostRefusedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}
export const isSshDeviceHostRefusedError = Schema.is(SshDeviceHostRefusedError);

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** ssh itself refused the connection before the host bootstrap ran. */
export class SshConnectError extends Schema.TaggedError<SshConnectError>()("SshConnectError", {
  reason: Schema.Literals(["host_key_unknown", "host_key_changed", "auth", "resolve", "connect"]),
  target: Schema.String,
  /** The ssh diagnostic line that identified the reason. */
  detail: Schema.String,
  /** The app's own known_hosts, where ssh reads that instead of `~/.ssh` (sandbox mode). */
  appKnownHosts: Schema.optional(Schema.String),
  /** The name known_hosts has the machine under, as ssh gave it. */
  knownAs: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const here = "the machine running this T3 Code server";
    const detail = this.detail.replace(/\.$/u, "");
    const app = this.appKnownHosts;
    switch (this.reason) {
      case "host_key_unknown":
        return app
          ? `SSH doesn't know the host key of ${this.target}, and the app's SSH config refuses unknown machines. Check the machine's key, then add it to the app's own list, ${app}.`
          : `SSH encountered an untrusted host key while connecting to ${this.target} from ${here}. Connect once with ssh from there to identify the host and verify its key before accepting it.`;
      case "host_key_changed":
        return app
          ? `The host key of ${this.target} changed, so SSH refused to connect. If you expected that, for example after reinstalling the machine, remove the old key from the app's own list with: ssh-keygen -f ${shellWord(app)} -R ${shellWord(this.knownAs ?? this.target.slice(this.target.lastIndexOf("@") + 1))}`
          : `SSH encountered a changed host key while connecting to ${this.target} from ${here}. Connect once with ssh from there to identify the affected host. If the change is expected, remove that host's old key with \`ssh-keygen -R\`, then verify and accept its new key.`;
      case "auth":
        return `SSH login failed while connecting to ${this.target}: ${detail}. ${app ? "Add the app's SSH key, shown in Settings → Devices, to ~/.ssh/authorized_keys on that machine." : `SSH from ${here} must log in without a prompt.`}`;
      case "resolve":
        return `Could not resolve the host name ${this.target} from ${here}: ${detail}.`;
      case "connect":
        return `Could not reach ${this.target} from ${here}: ${detail}. Check that the host is on, its SSH server is running, and the address and port are right.`;
    }
  }
}
export const isSshConnectError = Schema.is(SshConnectError);

/** The tunnel's ssh ended or stayed silent, with what it last said. */
class SshTunnelError extends Schema.TaggedError<SshTunnelError>()("SshTunnelError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
const isSshTunnelError = Schema.is(SshTunnelError);

// The other machine forbids forwarding, or this ssh can't make the socket.
const TUNNEL_REFUSED = /administratively prohibited|Could not request local forwarding/u;
const CONNECT_ATTEMPTS = 3;
/** ssh dropped or was too slow, which the next attempt may not see. */
const mayPass = ({ step, cause }: DeviceHost.DeviceHostError) =>
  isSshTunnelError(cause)
    ? !TUNNEL_REFUSED.test(cause.detail)
    : (step === "probe" || step === "start") && isSshCommandError(cause) && cause.exitCode === 255;

const Probe = Schema.Struct({
  nodePath: Schema.String,
  tools: Schema.optional(DeviceToolVersions),
  platforms: Schema.Array(DevicePlatformAvailability),
});
const Started = Schema.Struct({
  ...Probe.fields,
  hubPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  hubToken: Schema.String,
  helpers: Schema.Struct({
    serveSimAxSettings: Schema.NullOr(Schema.String),
    serveSimCli: Schema.NullOr(Schema.String),
  }),
});
const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(Probe));
const decodeStarted = Schema.decodeUnknownEffect(Schema.fromJsonString(Started));
const targetFor = (config: SshDeviceHostConfig) => ({
  alias: config.target,
  hostname: config.target,
  username: null,
  port: config.port ?? null,
});
const identityArgs = (config: SshDeviceHostConfig) =>
  config.identityFile ? ["-i", config.identityFile] : [];
const commandArgs = (script: string) => [
  "sh",
  "-c",
  quoteRemoteArg(remoteDeviceEnvironment + script),
];
const isSshCommandError = Schema.is(SshCommandError);

// ssh exits 255 for its own failures; the remote bootstrap never does.
const SSH_CONNECT_FAILURES: ReadonlyArray<readonly [SshConnectError["reason"], RegExp]> = [
  ["host_key_changed", /REMOTE HOST IDENTIFICATION HAS CHANGED/u],
  ["host_key_unknown", /^Host key verification failed\.$/u],
  [
    "auth",
    /^\S+: (?:Permission denied \(|No supported authentication methods)|: Too many authentication failures$/u,
  ],
  ["resolve", /^ssh: Could not resolve hostname /u],
  ["connect", /^ssh: connect to host /u],
];
const knownHostsName = (stderr: string) =>
  /^Host key for (\S+) has changed and you have requested strict checking\.\r?$/mu.exec(
    stderr,
  )?.[1];
/** What ssh said when it gave up, as an error that tells the user what to do. */
const sshConnectError = Effect.fn("SshDeviceHost.sshConnectError")(function* (
  config: SshDeviceHostConfig,
  stderr: string,
  cause: unknown,
) {
  const lines = stderr.split(/\r?\n/u).map((line) => line.trim());
  for (const [reason, pattern] of SSH_CONNECT_FAILURES) {
    const detail = lines.find((line) => pattern.test(line));
    if (detail === undefined) continue;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    return new SshConnectError({
      reason,
      target: config.target,
      detail,
      ...((yield* SandboxMode)
        ? { appKnownHosts: appSshFiles(yield* Path.Path, baseDir).knownHosts }
        : {}),
      knownAs: knownHostsName(stderr),
      cause,
    });
  }
  return undefined;
});

const bootstrap = Effect.fn("SshDeviceHost.bootstrap")(function* (
  config: SshDeviceHostConfig,
  owner: string,
  mode: "probe" | "start" | "stop",
) {
  return yield* runSshCommand(targetFor(config), {
    preHostArgs: identityArgs(config),
    remoteCommandArgs: commandArgs(
      'command -v node >/dev/null 2>&1 || { echo "Node is missing from the non-interactive SSH PATH" >&2; exit 1; }; exec node',
    ),
    stdin: remoteDeviceScript(owner, mode),
    timeoutMs: mode === "start" ? 1_300_000 : 45_000,
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const refused =
          isSshCommandError(error) && error.exitCode === 255
            ? yield* sshConnectError(config, error.stderr, error)
            : undefined;
        return yield* new DeviceHost.DeviceHostError({
          hostId: config.id,
          step: mode,
          cause: refused ?? error,
        });
      }),
    ),
  );
});

const SANDBOX_SSH_TO_SELF =
  "This SSH target is the computer the app runs on. The app runs in a sandbox and doesn't use devices there. Enter another machine.";
const WINDOWS_SERVER = "SSH device hosts need a T3 Code server on Linux or macOS, not Windows.";

/** Why this server never connects to `config`, or undefined when it may. */
export const refusal = Effect.fn("SshDeviceHost.refusal")(function* (config: SshDeviceHostConfig) {
  // The tunnel ends in a Unix socket, which Windows' OpenSSH can't listen on.
  if (yield* HostProcess.isWindows) return WINDOWS_SERVER;
  // A login on this computer would let what runs in the sandbox out of it.
  if ((yield* SandboxMode) && (yield* isLocalSshDeviceHost(config))) return SANDBOX_SSH_TO_SELF;
  return undefined;
});

// cmd expands only %OS% and PowerShell only $env:OS; POSIX shells expand neither to Windows_NT.
const explainWindowsHost = Effect.fn("SshDeviceHost.explainWindowsHost")(function* (
  config: SshDeviceHostConfig,
  error: DeviceHost.DeviceHostError,
) {
  const cause = error.cause;
  // Windows ssh.exe preserves full remote exit statuses such as 9009.
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return yield* error;
  let windows = yield* runSshCommand(targetFor(config), {
    preHostArgs: identityArgs(config),
    remoteCommandArgs: ["echo %OS% $env:OS"],
    timeoutMs: 15_000,
  }).pipe(
    Effect.map(({ stdout }) => /(?:^|\s)Windows_NT(?:\s|$)/u.test(stdout)),
    Effect.orElseSucceed(() => false),
  );
  if (!windows) {
    // Git Bash does not expand Windows shell variables, but its Node still reports win32.
    windows = yield* runSshCommand(targetFor(config), {
      preHostArgs: identityArgs(config),
      remoteCommandArgs: ["node", "-p", "process.platform"],
      timeoutMs: 15_000,
    }).pipe(
      Effect.map(({ stdout }) => stdout.trim() === "win32"),
      Effect.orElseSucceed(() => false),
    );
  }
  if (!windows) return yield* error;
  return yield* new DeviceHost.DeviceHostError({
    hostId: config.id,
    step: error.step,
    cause: new SshWindowsHostError({ cause }),
  });
});

const ownerFor = Effect.fn("SshDeviceHost.ownerFor")(function* (hostId: string) {
  const fs = yield* FileSystem.FileSystem;
  const server = yield* ServerConfig.ServerConfig;
  const environmentId = yield* fs
    .readFileString(server.environmentIdPath)
    .pipe(Effect.orElseSucceed(() => server.stateDir));
  const digest = yield* Digest.Digest;
  const owner = yield* digest
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${environmentId}\0${server.stateDir}\0${hostId}`),
    )
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  return owner.slice(0, 24);
});

export const probe = Effect.fn("SshDeviceHost.probe")(function* (
  config: SshDeviceHostConfig,
  owner?: string,
) {
  const refused = yield* refusal(config);
  if (refused !== undefined)
    return yield* new DeviceHost.DeviceHostError({
      hostId: config.id,
      step: "probe",
      cause: new SshDeviceHostRefusedError({ reason: refused }),
    });
  const result = yield* bootstrap(config, owner ?? (yield* ownerFor(config.id)), "probe").pipe(
    Effect.catchTags({ DeviceHostError: (error) => explainWindowsHost(config, error) }),
  );
  const value = yield* decodeProbe(result.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceHost.DeviceHostError({ hostId: config.id, step: "reading probe result", cause }),
    ),
  );
  return {
    id: config.id,
    label: config.label,
    kind: "ssh",
    tools: value.tools,
    hubInstalled:
      value.tools?.hub.installedVersions.includes(value.tools.hub.requiredVersion) ?? false,
    agentDeviceInstalled:
      value.tools?.agent.installedVersions.includes(value.tools.agent.requiredVersion) ?? false,
    platforms: value.platforms,
  } satisfies DeviceHostSummary;
});

export const make = Effect.fn("SshDeviceHost.make")(function* (
  config: SshDeviceHostConfig,
  onStatus: (
    status: "starting" | "ready" | "failed",
    detail?: string,
  ) => Effect.Effect<void> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* ServerConfig.ServerConfig;
  const clientArgs = yield* SshClientArgs;
  const sandboxMode = yield* SandboxMode;
  const openHubSocket = yield* HubSocket.OpenHubSocket;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const parentScope = yield* Scope.Scope;
  const ssh = yield* resolveSshCommand;
  const owner = yield* ownerFor(config.id);
  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
      | Digest.Digest
      | ServerConfig.ServerConfig
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig.ServerConfig, server),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(SshClientArgs, clientArgs),
      Effect.provideService(SandboxMode, sandboxMode),
    );
  const lock = yield* Semaphore.make(1);
  /** Counts stops, so a reconnect from before one gives up. */
  let stops = 0;
  let activated = false;
  let ready: DeviceHost.DeviceHostReady | null = null;
  let connectionScope: Scope.Closeable | null = null;
  let reconnectScope: Scope.Closeable | null = null;
  let summary: DeviceHostSummary = {
    id: config.id,
    label: config.label,
    kind: "ssh",
    hubInstalled: false,
    agentDeviceInstalled: false,
    platforms: [],
  };

  const run: DeviceHost.DeviceHostReady["run"] = (command, args, options) =>
    provide(
      runSshCommand(targetFor(config), {
        preHostArgs: identityArgs(config),
        // Match the hub cwd so relative executables and PATH entries resolve identically.
        remoteCommandArgs: commandArgs(
          `cd "$HOME/${HOME_DIRECTORY_NAME}/device/hosts/${owner}" && exec ${[command, ...args].map(quoteRemoteArg).join(" ")}`,
        ),
        keepErrorOutputTail: true,
        ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
    ).pipe(
      Effect.map((result) => ({ ...result, code: 0 })),
      Effect.catch((error) =>
        Effect.succeed({
          stdout: "stdout" in error ? (error.stdout ?? "") : "",
          stderr: error.message,
          code: "exitCode" in error ? (error.exitCode ?? 127) : 127,
        }),
      ),
    );

  const platformAvailability: DeviceHost.DeviceHost["Service"]["platformAvailability"] = (
    platform,
  ) =>
    provide(probe(config, owner)).pipe(
      Effect.map((value) => {
        summary = { ...summary, platforms: value.platforms };
        return value.platforms.find((p) => p.platform === platform)!;
      }),
      Effect.orElseSucceed(() => ({
        platform,
        available: false,
        reason: "Cannot reach device host. Test its SSH connection in Settings.",
      })),
    );

  const connectOnce = Effect.fn("SshDeviceHost.connectOnce")(function* (): Effect.fn.Return<
    DeviceHost.DeviceHostReady,
    DeviceHost.DeviceHostError
  > {
    activated = true;
    const result = yield* provide(bootstrap(config, owner, "start"));
    yield* onStatus("starting");
    const remote = yield* decodeStarted(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "reading host endpoints",
            cause,
          }),
      ),
    );
    summary = {
      ...summary,
      platforms: remote.platforms,
      tools: remote.tools,
      hubInstalled: true,
    };
    const scope = yield* Scope.make();
    connectionScope = scope;
    const { socketPath, transport } = yield* provide(
      openHubSocket.pipe(Effect.provideService(Scope.Scope, scope)),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "preparing the hub socket",
            cause,
          }),
      ),
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          ssh,
          [
            ...clientArgs,
            ...baseSshArgs(targetFor(config), { batchMode: "yes" }),
            ...identityArgs(config),
            "-o",
            "ExitOnForwardFailure=yes",
            // A user's config could clear the -L forwards, which ssh would then never bind
            // while still running the command that prints the marker.
            "-o",
            "ClearAllForwardings=no",
            // Multiplexed clients exit after handing forwards to the master; own this connection.
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "ControlPersist=no",
            "-o",
            "ServerAliveInterval=10",
            "-o",
            "ServerAliveCountMax=3",
            // The folder is new, so a file already at the path is not ours to replace.
            "-o",
            "StreamLocalBindUnlink=no",
            "-o",
            "StreamLocalBindMask=0177",
            "-T",
            "-L",
            `${socketPath}:127.0.0.1:${remote.hubPort}`,
            "--",
            config.target,
            // The server holds the only write end of this stdin, so when it exits for any
            // reason the remote command sees EOF and ssh exits once its forwarded connections
            // close, instead of being orphaned. `exec` makes sshd, not a login shell, its parent.
            "exec",
            "sh",
            "-c",
            quoteRemoteArg(HOLD_TUNNEL),
          ],
          { stdin: TUNNEL_HEARTBEAT, stdout: "pipe", stderr: "pipe" },
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new DeviceHost.DeviceHostError({
              hostId: config.id,
              step: "forwarding the hub",
              cause,
            }),
        ),
      );
    let stderr = "";
    const stderrRead = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderr = (stderr + chunk).slice(-2000);
        }),
      ),
      Effect.forkIn(scope),
    );
    // OpenSSH binds the -L listener before it starts the remote command, and with
    // ExitOnForwardFailure it exits instead when it cannot bind. So nothing, not even a
    // readiness probe, reaches the socket until the remote command reports in.
    const forwardsHeld = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line === FORWARDS_HELD),
      Stream.runHead,
      Effect.timeoutOption("15 seconds"),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(Option.none),
    );
    const tunnelFailed = (step: string, fallback: string) =>
      // ssh's reason can arrive just after its stdout ended.
      Fiber.await(stderrRead).pipe(
        Effect.timeoutOption("1 second"),
        Effect.andThen(Effect.suspend(() => provide(sshConnectError(config, stderr, stderr)))),
        Effect.flatMap(
          (refused) =>
            new DeviceHost.DeviceHostError({
              hostId: config.id,
              step,
              cause: refused ?? new SshTunnelError({ detail: stderr.trim() || fallback }),
            }),
        ),
      );
    if (Option.isNone(forwardsHeld)) {
      return yield* tunnelFailed("forwarding the hub", "SSH did not confirm its forward.");
    }
    const forwardLost = Effect.suspend(() =>
      tunnelFailed("waiting for SSH forward", "SSH exited and dropped its forward."),
    );
    const { http } = transport;
    // The hub checks Host and Origin against its own address on the remote machine.
    const hubOrigin = `http://127.0.0.1:${remote.hubPort}`;
    const next = {
      nodePath: remote.nodePath,
      hub: { origin: hubOrigin, token: remote.hubToken, transport },
      devices: makeDeviceHubOperations({
        hostId: config.id,
        origin: hubOrigin,
        token: remote.hubToken,
        http,
        run,
        // Keep probing negative reports so tooling installed after connecting is still found.
        platformAvailable: (platform) =>
          Effect.suspend(() =>
            summary.platforms.some((p) => p.platform === platform && p.available)
              ? Effect.succeed(true)
              : platformAvailability(platform).pipe(
                  Effect.map((availability) => availability.available),
                ),
          ),
      }),
      helpers: remote.helpers,
      run,
    };
    yield* waitForHttpReady({
      baseUrl: hubOrigin,
      path: "/readyz",
      timeoutMs: 15000,
      makeError: () =>
        new DeviceHost.DeviceHostError({
          hostId: config.id,
          step: "waiting for SSH forward",
          cause: new SshTunnelError({
            detail: stderr.trim() || "Forwarded endpoint did not answer.",
          }),
        }),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.raceFirst(child.exitCode.pipe(Effect.ignore, Effect.andThen(forwardLost))),
    );
    // Later requests carry the token, so the socket must still be the one ssh holds.
    if (!(yield* child.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
      return yield* forwardLost;
    }
    ready = next;
    yield* onStatus("ready");
    reconnectScope = scope;
    // Reconnect also repairs helpers that died while SSH itself stayed connected.
    // A loaded host can miss a probe or two while still working, and reconnecting
    // then drops the forward in use, so only consecutive misses count.
    const unhealthy = Effect.gen(function* () {
      let misses = 0;
      while (true) {
        yield* Effect.sleep("10 seconds");
        const alive = yield* http.get(`${hubOrigin}/readyz`).pipe(
          Effect.timeout("5 seconds"),
          Effect.map((r) => r.status === 200),
          Effect.orElseSucceed(() => false),
        );
        misses = alive ? 0 : misses + 1;
        if (misses >= UNHEALTHY_PROBE_LIMIT) return;
      }
    });
    const stopsBefore = stops;
    yield* Effect.gen(function* () {
      yield* Effect.raceFirst(child.exitCode.pipe(Effect.ignore), unhealthy);
      if (stops !== stopsBefore || connectionScope !== scope) return;
      ready = null;
      connectionScope = null;
      yield* onStatus("starting", "Reconnecting to device host…");
      yield* Scope.close(scope, Exit.void);
      let delay = 1000;
      while (true) {
        if (stops !== stopsBefore || reconnectScope !== scope) return;
        yield* Effect.sleep(delay);
        // Under the lock, the failed status too: a retry by the user is either done or not begun.
        const failed = yield* lock.withPermit(
          Effect.gen(function* () {
            if (stops !== stopsBefore || ready !== null || reconnectScope !== scope) return false;
            const result = yield* connect().pipe(Effect.asVoid, Effect.result);
            if (result._tag === "Success") return false;
            const error = result.failure;
            yield* onStatus(
              "failed",
              isSshConnectError(error.cause) ? error.cause.message : error.message,
            );
            return true;
          }),
        );
        if (!failed) return;
        delay = Math.min(delay * 2, 30000);
      }
    }).pipe(Effect.forkIn(parentScope));
    return next;
  });

  const closeConnection = Effect.suspend(() => {
    const failedScope = connectionScope;
    connectionScope = null;
    ready = null;
    return failedScope ? Scope.close(failedScope, Exit.void) : Effect.void;
  });

  const connect = () => connectOnce().pipe(Effect.onError(() => closeConnection));

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (ready) return ready;
        summary = yield* provide(probe(config, owner));
        yield* onPhase(
          summary.hubInstalled ? "starting" : "installing",
          summary.hubInstalled
            ? undefined
            : deviceToolInstallMessage("device hub", summary.tools?.hub),
        );
        return yield* connect();
      }).pipe(Effect.retry({ times: CONNECT_ATTEMPTS - 1, while: mayPass })),
    );
  const stop = lock.withPermit(
    Effect.gen(function* () {
      stops++;
      ready = null;
      reconnectScope = null;
      if (connectionScope) yield* Scope.close(connectionScope, Exit.void);
      connectionScope = null;
      if (activated) yield* provide(bootstrap(config, owner, "stop")).pipe(Effect.ignore);
      activated = false;
    }),
  );
  yield* Effect.addFinalizer(() => stop);
  return {
    id: config.id,
    label: config.label,
    summary: Effect.sync(() => summary),
    inspect: provide(probe(config, owner)).pipe(
      Effect.tap((value) =>
        Effect.sync(() => {
          summary = value;
        }),
      ),
    ),
    current: Effect.sync(() => ready),
    ensureReady,
    // agent-device's CLI dials a TCP port, and only threads on this machine ran it. Without them
    // its daemon has no users, so the host starts none.
    ensureAgentReady: (onPhase) =>
      ensureReady(onPhase).pipe(Effect.map((value) => ({ ...value, agentDevice: null }))),
    stopAgent: Effect.void,
    stop,
    platformAvailability,
  } satisfies DeviceHost.DeviceHost["Service"];
});
