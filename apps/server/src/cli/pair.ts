import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { PortSchema } from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatHostForUrl, isWildcardHost } from "@t3tools/shared/hostClassification";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import {
  buildTailscaleHttpsBaseUrl,
  DEFAULT_TAILSCALE_SERVE_PORT,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import * as BootService from "../cloud/bootService.ts";
import { devGatewayStateDir, devGatewayStateRefusal } from "@t3tools/host-files/manifest";
import {
  describeHostedWebApp,
  formatGatewayPairOutput,
  type GatewayCliError,
  isGatewayNotRunning,
  pairThroughGateway,
  type RemoteAccessNotSetUpError,
  turnOnRemoteAccess,
} from "../gateway/gatewayCli.ts";
import {
  devGatewayBinary,
  type GatewayMissingError,
  gatewayRequired,
  gatewayStateDir,
  resolveGatewayBinary,
} from "../gateway/gatewayEntry.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { detectSandboxMode } from "../sandboxMode.ts";
import {
  type PersistedServerRuntimeState,
  isProcessAlive,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  buildPairingUrl,
  isLoopbackHost,
  renderTerminalQrCode,
  resolveHeadlessConnectionString,
} from "../startupAccess.ts";
import { authScopesFlag } from "./authScopes.ts";
import { baseDirFlag, DurationFromString, networkFlag, resolveCliAuthConfig } from "./config.ts";
import { hostShellWord, resolveHostCliCommand, resolveHostCliHint } from "./invocation.ts";
import { refuseNetworkOptions } from "./noNetworkPort.ts";
import { viaHostSocket } from "./runningServer.ts";
import * as CliService from "./service.ts";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const PAIR_PROBE_TIMEOUT = Duration.millis(2_500);
// Tailscale's first HTTPS request may take seconds to provision a certificate.
const TAILSCALE_PROBE_ATTEMPTS = 5;
const TAILSCALE_PROBE_RETRY_DELAY = Duration.seconds(1);

export type PairStateVariant = "userdata" | "dev";

// Only devUrl's presence selects dev state; its value is unused.
const DEV_VARIANT_PLACEHOLDER_URL = new URL("http://localhost");

export class NoRunningServerError extends Schema.TaggedError<NoRunningServerError>()(
  "NoRunningServerError",
  {
    checkedStatePaths: Schema.Array(Schema.String),
    inLinkedWorktree: Schema.Boolean,
    serveCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      "No running T3 Code server found.",
      ...this.checkedStatePaths.map((statePath) => `  checked ${statePath}`),
      ...(this.inLinkedWorktree
        ? ["In a linked worktree, pass --base-dir to pair with a server outside it."]
        : []),
      `Start one with \`${this.serveCommand}\`.`,
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** Only f10-gateway pairs here, and none runs for this home. */
export class ServiceNotRunningError extends Schema.TaggedError<ServiceNotRunningError>()(
  "ServiceNotRunningError",
  { advice: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return this.advice;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class IncompatibleServerProtocolError extends Schema.TaggedError<IncompatibleServerProtocolError>()(
  "IncompatibleServerProtocolError",
  {
    serverVersion: Schema.String,
    serverProtocolVersion: Schema.Number,
    pairCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      `The running T3 Code server (${this.serverVersion}) speaks orchestration protocol ${String(this.serverProtocolVersion)}, but this CLI speaks protocol ${String(ORCHESTRATION_PROTOCOL_VERSION)}.`,
      `Pair with the matching CLI instead: \`${this.pairCommand}\`.`,
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleUnavailableError extends Schema.TaggedError<TailscaleUnavailableError>()(
  "TailscaleUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not talk to Tailscale. Is tailscaled running? Try `tailscale status`.";
  }
}

export class MagicDnsNameMissingError extends Schema.TaggedError<MagicDnsNameMissingError>()(
  "MagicDnsNameMissingError",
  {},
) {
  override get message(): string {
    return "This machine has no MagicDNS name. Run `tailscale up` and enable MagicDNS.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleSandboxedError extends Schema.TaggedError<TailscaleSandboxedError>()(
  "TailscaleSandboxedError",
  {},
) {
  override get message(): string {
    return "This app runs in a sandbox without the tailscale command, so it cannot turn on Tailscale Serve. Pair over your local network instead.";
  }
}

export class TailscaleServeNotEnabledError extends Schema.TaggedError<TailscaleServeNotEnabledError>()(
  "TailscaleServeNotEnabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve is not enabled on your tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServesOtherEnvironmentError extends Schema.TaggedError<ServesOtherEnvironmentError>()(
  "ServesOtherEnvironmentError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `Tailscale Serve on HTTPS port ${String(this.servePort)} already fronts a different T3 Code server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeFailedError extends Schema.TaggedError<TailscaleServeFailedError>()(
  "TailscaleServeFailedError",
  { servePort: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `tailscale serve failed for HTTPS port ${String(this.servePort)}. Run \`tailscale serve --https=${String(this.servePort)} --bg <local-url>\` by hand to see why.`;
  }
}

export class TailscaleOperatorRequiredError extends Schema.TaggedError<TailscaleOperatorRequiredError>()(
  "TailscaleOperatorRequiredError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Tailscale refused the Serve config because this user is not its operator. Run `sudo tailscale set --operator=$USER` once, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeTargetRefusedError extends Schema.TaggedError<TailscaleServeTargetRefusedError>()(
  "TailscaleServeTargetRefusedError",
  { localHost: Schema.String },
) {
  override get message(): string {
    return `This Tailscale install can only proxy to localhost, and the server listens on ${this.localHost}. Restart it with \`--host 127.0.0.1\` or \`--host 0.0.0.0\`, then run this command again.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServePortOccupiedError extends Schema.TaggedError<ServePortOccupiedError>()(
  "ServePortOccupiedError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `HTTPS port ${String(this.servePort)} on the tailnet already serves something that is not a T3 Code server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class RtcPairingUnavailableError extends Schema.TaggedError<RtcPairingUnavailableError>()(
  "RtcPairingUnavailableError",
  { reason: Schema.Literals(["with_tailscale", "no_gateway", "no_port"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "with_tailscale":
        return "Encrypted pairing links come from f10-gateway, not Tailscale. Drop --tailscale.";
      case "no_gateway":
        return "No dev server here runs under the dev f10-gateway, so there are no encrypted pairing links. Run `vp run gateway`, then `vp run dev`.";
      case "no_port":
        return "The running T3 Code server is an installed one, which only f10-gateway pairs. Run `f10 pair` from that installation instead.";
    }
  }
}

const resolveDirectPairingBaseUrl = (
  state: PersistedServerRuntimeState,
  platform: NodeJS.Platform,
): string =>
  state.devUrl ??
  resolveHeadlessConnectionString(state.host, state.port, {
    privateNetworkOnly: state.privateNetworkOnly,
    platform,
  });

export class DevServerNotProxiableError extends Schema.TaggedError<DevServerNotProxiableError>()(
  "DevServerNotProxiableError",
  { devUrl: Schema.String },
) {
  override get message(): string {
    return `Tailscale Serve can only proxy plain-HTTP local targets, and this dev server runs at ${this.devUrl}. Pair without --tailscale instead.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isDevServerNotProxiableError = Schema.is(DevServerNotProxiableError);

/** Publish the single-origin web dev port, which proxies the backend. Serve requires HTTP targets. */
const resolveTailscaleLocalTarget = (
  state: PersistedServerRuntimeState,
): { readonly localPort: number; readonly localHost?: string } | DevServerNotProxiableError => {
  if (state.devUrl !== undefined) {
    const devUrl = new URL(state.devUrl);
    if (devUrl.protocol !== "http:") {
      return new DevServerNotProxiableError({ devUrl: state.devUrl });
    }
    const localPort = devUrl.port.length > 0 ? Number.parseInt(devUrl.port, 10) : 80;
    return devUrl.hostname !== "[::1]" && isLoopbackHost(devUrl.hostname)
      ? { localPort }
      : { localPort, localHost: devUrl.hostname };
  }
  if (state.host !== undefined && !isWildcardHost(state.host)) {
    return { localPort: state.port, localHost: formatHostForUrl(state.host) };
  }
  return { localPort: state.port };
};

const formatPairOutput = (input: {
  readonly serverLabel: string;
  readonly origin: string;
  readonly pairingUrl: string;
  readonly token: string;
  readonly expiresAt: DateTime.Utc;
  readonly notes: ReadonlyArray<string>;
}): string =>
  [
    `Pairing with ${input.serverLabel} (${input.origin}).`,
    "",
    renderTerminalQrCode(input.pairingUrl),
    "",
    `Pairing URL: ${input.pairingUrl}`,
    `Token: ${input.token}`,
    `Expires: ${DateTime.formatIso(input.expiresAt)}`,
    ...input.notes.flatMap((note) => ["", `Note: ${note}`]),
    "",
  ].join("\n");

type EnvironmentProbeResult =
  | { readonly _tag: "descriptor"; readonly descriptor: ExecutionEnvironmentDescriptor }
  | { readonly _tag: "unreachable" }
  | { readonly _tag: "not-a-t3-server" };

const probeEnvironmentDescriptor: (
  baseUrl: string,
) => Effect.Effect<EnvironmentProbeResult, never, HttpClient.HttpClient> = Effect.fn(
  "pair.probeEnvironmentDescriptor",
)(
  function* (baseUrl: string) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(new URL(WELL_KNOWN_ENVIRONMENT_PATH, baseUrl).toString());
    const response = yield* client.execute(request).pipe(
      Effect.timeout(PAIR_PROBE_TIMEOUT),
      Effect.mapError(() => ({ _tag: "unreachable" }) as const),
    );
    // Gateway errors identify stale proxy mappings that pairing may repair.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { _tag: "unreachable" } as const;
    }
    const descriptor = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.mapError(() => ({ _tag: "not-a-t3-server" }) as const),
    );
    return { _tag: "descriptor", descriptor } as const;
  },
  Effect.catch((outcome) => Effect.succeed(outcome)),
);

interface DiscoveredPairTarget {
  readonly baseDir: string;
  readonly variant: PairStateVariant;
  readonly state: PersistedServerRuntimeState;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

const resolvePairBase = Effect.fn("pair.resolvePairBase")(function* (
  explicitBaseDir: string | undefined,
) {
  if (explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0) {
    return { baseDir: yield* resolveBaseDir(explicitBaseDir), inLinkedWorktree: false };
  }
  // Same precedence as dev-runner: inside a linked worktree only its own
  // `.t3` counts. Minting opens the target database with this checkout's
  // migrations, so falling back to the shared home could migrate the live
  // install with unreleased schema.
  const worktreeHome = yield* resolveWorktreeT3Home(yield* HostProcess.WorkingDirectory);
  if (worktreeHome !== undefined) return { baseDir: worktreeHome, inLinkedWorktree: true };
  const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  return {
    baseDir: yield* resolveBaseDir(Option.getOrUndefined(envHome)),
    inLinkedWorktree: false,
  };
});

const discoverPairTarget = Effect.fn("pair.discoverPairTarget")(function* (
  explicitBaseDir: string | undefined,
) {
  const hasExplicitBaseDir = explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0;
  const { baseDir, inLinkedWorktree } = yield* resolvePairBase(explicitBaseDir);

  const checkedStatePaths: Array<string> = [];
  for (const variant of ["userdata", "dev"] as const) {
    const derivedPaths = yield* ServerConfig.deriveServerPaths(
      baseDir,
      variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
      {},
    );
    const statePath = derivedPaths.serverRuntimeStatePath;
    checkedStatePaths.push(statePath);
    const state = yield* readPersistedServerRuntimeState(statePath);
    if (Option.isNone(state)) {
      continue;
    }
    // A dead server's port may be reused; do not mint tokens in its old database for another server.
    if (!isProcessAlive(state.value.pid)) {
      continue;
    }
    // Reachable or not, no link of this command's kind could lead to it.
    if (state.value.port === 0) {
      // The pid may belong to another program by now; only the lock proves a server.
      if (!isServerOwnershipHeld(statePath)) continue;
      return yield* new RtcPairingUnavailableError({ reason: "no_port" });
    }
    const probed = yield* probeEnvironmentDescriptor(state.value.origin).pipe(
      viaHostSocket(state.value.socketPath),
    );
    if (probed._tag !== "descriptor") {
      continue;
    }
    return {
      baseDir,
      variant,
      state: state.value,
      descriptor: probed.descriptor,
    } satisfies DiscoveredPairTarget;
  }
  const baseDirArgs = hasExplicitBaseDir ? ["--base-dir", explicitBaseDir] : [];
  return yield* new NoRunningServerError({
    checkedStatePaths,
    inLinkedWorktree,
    serveCommand: (yield* resolveHostCliCommand("serve", baseDirArgs)).command,
  });
});

/** Use the discovered state directory, independent of ambient config variables. */
const makePairServerConfig = Effect.fn(function* (input: {
  readonly target: DiscoveredPairTarget;
  readonly logLevel: ServerConfig.ServerConfig["Service"]["logLevel"];
}) {
  const { baseDir, variant, state } = input.target;
  // Worktree dev servers can use `userdata`; only the recorded devUrl marks a dev server.
  const devUrl = state.devUrl !== undefined ? new URL(state.devUrl) : undefined;
  const derivedPaths = yield* ServerConfig.deriveServerPaths(
    baseDir,
    variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
    {},
  );
  return ServerConfig.make({
    logLevel: input.logLevel,
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    mode: "web",
    port: state.port,
    host: state.host,
    cwd: process.cwd(),
    baseDir,
    ...derivedPaths,
    staticDir: undefined,
    devUrl,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    desktopTelemetryControlFd: undefined,
    resourceMonitorPath: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  });
});

const awaitEnvironmentDescriptor = Effect.fn(function* (baseUrl: string) {
  let last: EnvironmentProbeResult = { _tag: "unreachable" };
  for (let attempt = 0; attempt < TAILSCALE_PROBE_ATTEMPTS; attempt += 1) {
    last = yield* probeEnvironmentDescriptor(baseUrl);
    if (last._tag === "descriptor") {
      return last;
    }
    yield* Effect.sleep(TAILSCALE_PROBE_RETRY_DELAY);
  }
  return last;
});

const resolveTailscalePairingBase = Effect.fn("pair.resolveTailscalePairingBase")(
  function* (input: { readonly target: DiscoveredPairTarget; readonly servePort: number }) {
    const notes: Array<string> = [];
    const status = yield* readTailscaleStatus.pipe(
      Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
    );
    if (status.magicDnsName === null) {
      return yield* new MagicDnsNameMissingError();
    }
    // Without the capability `tailscale serve` blocks on an enablement URL
    // until it times out, which names neither the setting nor where to change it.
    if (status.httpsServeEnabled === false) {
      return yield* new TailscaleServeNotEnabledError();
    }
    const baseUrl = buildTailscaleHttpsBaseUrl({
      magicDnsName: status.magicDnsName,
      servePort: input.servePort,
    });

    // Only unreachable ports or this environment's mappings are safe to reconfigure.
    const existing = yield* probeEnvironmentDescriptor(baseUrl);
    if (existing._tag === "descriptor") {
      if (existing.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
      // A dev backend also answers /.well-known, but /pair needs the web origin.
      if (input.target.state.devUrl === undefined) {
        return { baseUrl, notes };
      }
    }
    if (existing._tag === "not-a-t3-server") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }

    const localTarget = resolveTailscaleLocalTarget(input.target.state);
    if (isDevServerNotProxiableError(localTarget)) {
      return yield* localTarget;
    }
    // The probe above fails whenever this host cannot reach its own MagicDNS name, so the Serve
    // config, not the probe, decides whether the port is free.
    const platform = yield* HostProcess.Platform;
    const holder = yield* readTailscaleServeRootHolder(input.servePort, {
      host: (localTarget.localHost ?? "127.0.0.1").replace(/^\[|\]$/gu, ""),
      port: localTarget.localPort,
    }).pipe(Effect.mapError((cause) => new TailscaleUnavailableError({ cause })));
    if (holder === "other") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }
    yield* ensureTailscaleServe({
      localPort: localTarget.localPort,
      servePort: input.servePort,
      ...(localTarget.localHost !== undefined ? { localHost: localTarget.localHost } : {}),
    }).pipe(
      Effect.mapError((cause) => {
        const diagnostic =
          cause._tag === "TailscaleCommandExitError" ? cause.stderrDiagnostic : undefined;
        if (diagnostic === "unsupported-target" && localTarget.localHost !== undefined) {
          return new TailscaleServeTargetRefusedError({ localHost: localTarget.localHost });
        }
        // Only Linux tailscaled has an operator; elsewhere a denial needs another fix.
        if (diagnostic === "permission-denied" && platform === "linux") {
          return new TailscaleOperatorRequiredError({ cause });
        }
        return new TailscaleServeFailedError({ servePort: input.servePort, cause });
      }),
    );
    notes.push(
      `Tailscale Serve now maps ${baseUrl} to this server and persists across restarts. Remove it with \`tailscale serve --https=${String(input.servePort)} --set-path=/ off\`.`,
    );

    const probed = yield* awaitEnvironmentDescriptor(baseUrl);
    if (probed._tag === "descriptor") {
      if (probed.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
    } else {
      notes.push(
        "The HTTPS endpoint has not answered yet. First use can take a moment while Tailscale provisions certificates.",
      );
    }
    return { baseUrl, notes };
  },
);

const mintPairingLink = Effect.fn("pair.mintPairingLink")(function* (input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly label: Option.Option<string>;
}) {
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* environmentAuth.createPairingLink({
      scopes: input.scopes,
      subject: "one-time-token",
      label: Option.getOrElse(input.label, () => "t3 pair"),
      ...(Option.isSome(input.ttl) ? { ttl: input.ttl.value } : {}),
    });
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(input.config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, input.config.logLevel)),
      ),
    ),
  );
});

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(DurationFromString),
  Flag.withDescription(
    "Token TTL, for example `5m`, `1h`, or `15 minutes`. Defaults to 5 minutes.",
  ),
  Flag.optional,
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional label shown in the server's connections list."),
  Flag.optional,
);

const tailscaleFlag = networkFlag(
  Flag.Boolean("tailscale").pipe(
    Flag.withDescription(
      "Publish the server over Tailscale Serve HTTPS and pair through the tailnet URL.",
    ),
    Flag.withDefault(false),
  ),
);

const tailscaleServePortFlag = networkFlag(
  Flag.Int("tailscale-serve-port").pipe(
    Flag.withSchema(PortSchema),
    Flag.withDescription(
      `HTTPS port for Tailscale Serve when --tailscale is enabled. Defaults to ${DEFAULT_TAILSCALE_SERVE_PORT}.`,
    ),
    Flag.optional,
  ),
);

const rtcFlag = Flag.Boolean("rtc").pipe(
  Flag.withDescription(
    "Print an end-to-end encrypted pairing link from f10-gateway (what `pair` does whenever the server runs under it).",
  ),
  Flag.withDefault(false),
);

/** Asks before it turns remote access on. No or Ctrl+C at any question changes nothing. */
const offerRemoteAccess = Effect.fn("pair.offerRemoteAccess")(function* (
  gateway: string,
  stateDir: string,
  notSetUp: RemoteAccessNotSetUpError,
) {
  if (notSetUp.forbiddenByPolicy) return yield* notSetUp.refusal;
  yield* Console.log(
    [
      "This machine can't be paired with yet: remote access is not set up here.",
      `Devices find it through ${notSetUp.servers}. IP addresses and connection times are visible there, never what is sent.`,
      ...(notSetUp.hostedWebApp === undefined ? [] : [describeHostedWebApp(notSetUp.hostedWebApp)]),
      "",
    ].join("\n"),
  );
  return yield* Effect.gen(function* () {
    if (
      !(yield* Prompt.run(Prompt.Confirm({ message: "Turn on remote access?", initial: false })))
    ) {
      return yield* notSetUp;
    }
    const { set, undo } = yield* turnOnRemoteAccess({
      gateway,
      stateDir,
      askWebAppUrl: Effect.fnUntraced(function* (refused) {
        if (refused) {
          yield* Console.log(
            "That address can't be used. It must start with https:// (http:// only for localhost) and have no user name, ? or #.",
          );
        }
        return yield* Prompt.run(
          Prompt.String({ message: "Address of the F10 Code web app you host (https://…)" }),
        );
      }),
    });
    yield* Console.log(`Remote access is on (set ${set.join(", ")}). To turn it off: ${undo}\n`);
  }).pipe(Effect.catchTags({ QuitError: () => Effect.fail(notSetUp) }));
});

/** Mints a link with f10-gateway's `pair` and prints it with its QR code. */
const printGatewayLink = Effect.fn("pair.printGatewayLink")(function* (
  gateway: string,
  stateDir: string,
  flags: {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly ttl: Option.Option<Duration.Duration>;
    readonly label: Option.Option<string>;
  },
) {
  const pair = pairThroughGateway({
    gateway,
    stateDir,
    scopes: flags.scopes,
    ttl: flags.ttl,
    label: flags.label,
  });
  const link = yield* pair.pipe(
    Effect.catchTags({
      RemoteAccessNotSetUpError: (notSetUp) =>
        process.stdin.isTTY && process.stdout.isTTY
          ? offerRemoteAccess(gateway, stateDir, notSetUp).pipe(Effect.andThen(pair))
          : Effect.fail(notSetUp),
    }),
    Effect.provide(ProcessRunner.layer),
  );
  return yield* Console.log(
    formatGatewayPairOutput({
      hostLabel: yield* HostProcess.Hostname,
      link,
      renderQr: renderTerminalQrCode,
    }),
  );
});

/** Says what to run when no gateway answers for this home, or none is installed in it. */
const explainNotRunning = Effect.fn("pair.explainNotRunning")(function* (
  baseDir: Option.Option<string>,
  cause: GatewayCliError | GatewayMissingError,
) {
  if (cause._tag === "GatewayCliError" && !isGatewayNotRunning(cause)) return yield* cause;
  const config = yield* resolveCliAuthConfig({ baseDir }, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  const status = yield* Effect.flatMap(BootService.BootService, (service) => service.status).pipe(
    Effect.provide(CliService.layer(config)),
    Effect.orElseSucceed(() => undefined),
  );
  if (status?.otherBaseDir !== undefined) {
    const pair = yield* resolveHostCliHint("pair", Option.some(status.otherBaseDir));
    return yield* new ServiceNotRunningError({
      advice: `The T3 Code service on this machine uses another home, ${status.otherBaseDir}, and nothing runs for ${config.baseDir}. To pair with that service, run \`${pair}\`.`,
      cause,
    });
  }
  if (cause._tag === "GatewayMissingError") return yield* cause;
  return yield* new ServiceNotRunningError({
    advice: `${yield* CliService.describeNotRunning(status, baseDir)}\n\nThen run \`${yield* resolveHostCliHint("pair", baseDir)}\` again.`,
    cause,
  });
});

export const pairCommand = Command.make("pair", {
  baseDir: baseDirFlag,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: ttlFlag,
  label: labelFlag,
  tailscale: tailscaleFlag,
  tailscaleServePort: tailscaleServePortFlag,
  rtc: rtcFlag,
}).pipe(
  Command.withDescription(
    "Mint a pairing token for a running T3 Code server and print it as a QR code.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const cliLogLevel = yield* GlobalFlag.LogLevel;
      const logLevel = Option.getOrElse(cliLogLevel, () => "Warn" as const);

      const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
      // Only f10-gateway pairs on a packaged Linux install, whatever the server says or does.
      if (yield* gatewayRequired) {
        yield* refuseNetworkOptions({
          "--tailscale": flags.tailscale,
          "--tailscale-serve-port": Option.isSome(flags.tailscaleServePort),
        });
        const t3Home = yield* Config.String("T3CODE_HOME").pipe(Config.option);
        const baseDir = yield* resolveBaseDir(explicitBaseDir ?? Option.getOrUndefined(t3Home));
        const stateDir = gatewayStateDir(yield* Path.Path, baseDir);
        return yield* resolveGatewayBinary(baseDir).pipe(
          Effect.flatMap((gateway) => printGatewayLink(gateway, stateDir, flags)),
          Effect.catchTags({
            GatewayCliError: (error) => explainNotRunning(flags.baseDir, error),
            GatewayMissingError: (error) => explainNotRunning(flags.baseDir, error),
          }),
        );
      }
      if (flags.rtc) {
        if (flags.tailscale) {
          return yield* new RtcPairingUnavailableError({ reason: "with_tailscale" });
        }
        // A checkout mints only through the gateway its dev server started, never the live
        // install's, whichever servers run: the same state rule as apps/server/scripts/dev.ts.
        const { baseDir } = yield* resolvePairBase(explicitBaseDir);
        const userHome = yield* HostProcess.HomeDirectory;
        const stateDir = devGatewayStateDir(baseDir, userHome);
        if (devGatewayStateRefusal(stateDir, userHome) !== undefined) {
          return yield* new RtcPairingUnavailableError({ reason: "no_gateway" });
        }
        return yield* printGatewayLink(yield* devGatewayBinary, stateDir, flags).pipe(
          Effect.catchTags({
            GatewayCliError: (error) =>
              Effect.fail(
                isGatewayNotRunning(error)
                  ? new RtcPairingUnavailableError({ reason: "no_gateway" })
                  : error,
              ),
          }),
        );
      }
      const target = yield* discoverPairTarget(explicitBaseDir);
      // Each protocol keeps auth in its own database, so a token minted here
      // for another protocol's server would never be accepted by it. Refuse
      // before any local layer opens (and migrates) that database.
      const serverProtocolVersion = target.descriptor.orchestrationProtocolVersion ?? 1;
      if (serverProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION) {
        const platform = yield* HostProcess.Platform;
        const baseDirArgs =
          explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0
            ? ` --base-dir ${hostShellWord(platform, explicitBaseDir)}`
            : "";
        return yield* new IncompatibleServerProtocolError({
          serverVersion: target.descriptor.serverVersion,
          serverProtocolVersion,
          pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`,
        });
      }

      const sandboxMode = yield* detectSandboxMode;
      const notes: Array<string> = [];
      let pairingBaseUrl: string;
      if (flags.tailscale) {
        if (sandboxMode) return yield* new TailscaleSandboxedError();
        // Serve stays on after this command exits, so refuse before turning it on.
        const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
        if (!ManagedLimits.allowsRemoteClients(policy)) {
          return yield* ManagedLimits.refuseRemoteClients(
            policy,
            "so Tailscale Serve cannot be turned on",
          );
        }
        const resolved = yield* resolveTailscalePairingBase({
          target,
          servePort: Option.getOrElse(flags.tailscaleServePort, () => DEFAULT_TAILSCALE_SERVE_PORT),
        });
        pairingBaseUrl = resolved.baseUrl;
        notes.push(...resolved.notes);
      } else {
        pairingBaseUrl = resolveDirectPairingBaseUrl(target.state, yield* HostProcess.Platform);
        if (isLoopbackHost(new URL(pairingBaseUrl).hostname)) {
          const upCommand = yield* resolveHostCliHint(
            "up",
            Option.filter(flags.baseDir, (dir) => dir.trim().length > 0),
          );
          notes.push(
            sandboxMode
              ? `This URL is only reachable from this machine. To reach it from your other devices, run \`${upCommand}\`.`
              : `This URL is only reachable from this machine. To reach it from your other devices, run \`${upCommand}\`, or re-run with --tailscale.`,
          );
        } else if (target.state.privateNetworkOnly) {
          notes.push(
            sandboxMode
              ? "This URL works only from this machine's local network."
              : "This URL works only from this machine's local network. From elsewhere, re-run with --tailscale.",
          );
        }
        if (target.variant === "dev" && target.state.devUrl === undefined) {
          notes.push(
            "This dev server did not record its web URL; restart it so pairing can go through the web origin.",
          );
        }
      }

      const config = yield* makePairServerConfig({ target, logLevel });
      const issued = yield* mintPairingLink({
        config,
        scopes: flags.scopes,
        ttl: flags.ttl,
        label: flags.label,
      });
      const pairingUrl = buildPairingUrl(pairingBaseUrl, issued.credential);

      yield* Console.log(
        formatPairOutput({
          serverLabel: target.descriptor.label,
          origin: target.state.origin,
          pairingUrl,
          token: issued.credential,
          expiresAt: issued.expiresAt,
          notes,
        }),
      );
    }),
  ),
);
