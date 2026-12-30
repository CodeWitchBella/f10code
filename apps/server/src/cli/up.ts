import type { RtcGatewayStatus } from "@t3tools/contracts/rtcAuth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import type * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as CliError from "effect/cli/CliError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as References from "effect/References";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import { hostAgentsUnavailable } from "../vm/agentsUnavailable.ts";
import * as ServerConfig from "../config.ts";
import { gatewayAdvice } from "../gateway/gatewayAge.ts";
import {
  formatGatewayStatus,
  gatewayStatus,
  isGatewayNotRunning,
  printable,
} from "../gateway/gatewayCli.ts";
import {
  GATEWAY_BUILD,
  GatewayInFlatpakError,
  gatewayRequired,
  gatewayStateDir,
  resolveGatewayBinary,
} from "../gateway/gatewayEntry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { updateReleaseBaseUrl } from "../policy/managedUpdates.ts";
import { networkFlag, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { ignoredNetworkSettings, NO_NETWORK_PORT, refuseNetworkOptions } from "./noNetworkPort.ts";
import * as CliService from "./service.ts";
import { createUpdateProgress } from "./updateProgress.ts";

/** How other devices reach this machine now. */
interface Setup {
  readonly service: BootService.BootServiceStatus;
  readonly lan: boolean;
  /** An installed service with no T3CODE_LAN or T3CODE_HOST keeps the old default: on. */
  readonly lanFromOldDefault: boolean;
  readonly host: string | undefined;
  /** The server opens no network port, so there is no access to choose: only f10-gateway pairs. */
  readonly gateway: boolean;
  /** service.env settings that ask for a port `gateway` doesn't open. */
  readonly ignored: ReadonlyArray<string>;
}

const readSetup = Effect.fn("cli.up.read_setup")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* (yield* BootService.BootService).status;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  if (yield* gatewayRequired) {
    return {
      service,
      lan: false,
      lanFromOldDefault: false,
      host: undefined,
      gateway: true,
      ignored: ignoredNetworkSettings(entries),
    } satisfies Setup;
  }
  // Parsed as the server parses it.
  const lan = yield* Config.Boolean("T3CODE_LAN")
    .pipe(Config.option)
    .parse(ConfigProvider.fromEnv({ env: entries }));
  // Another home's service doesn't read this home's service.env.
  const servesThisHome = service.installed && service.otherBaseDir === undefined;
  return {
    service,
    lan: Option.getOrElse(lan, () => servesThisHome),
    lanFromOldDefault: Option.isNone(lan) && servesThisHome && entries.T3CODE_HOST === undefined,
    host: entries.T3CODE_HOST,
    gateway: false,
    ignored: [],
  } satisfies Setup;
});

const baseDirArgsOf = (baseDir: Option.Option<string>) =>
  Option.match(baseDir, { onNone: () => [], onSome: (dir) => ["--base-dir", dir] });

/** The commands hints name, run with the caller's --base-dir and launcher. */
const resolveHints = Effect.fn("cli.up.resolve_hints")(function* (baseDir: Option.Option<string>) {
  const baseDirArgs = baseDirArgsOf(baseDir);
  const command = (subcommand: string, args: ReadonlyArray<string> = []) =>
    Effect.map(resolveHostCliCommand(subcommand, [...baseDirArgs, ...args]), (r) => r.command);
  return {
    run: yield* command(""),
    pair: yield* command("pair"),
    up: yield* command("up"),
    install: yield* command("service install"),
    upNoLan: yield* command("up", ["--no-lan"]),
  };
});
type Hints = Effect.Success<ReturnType<typeof resolveHints>>;

const formatSetup = (setup: Setup, hints: Hints) => {
  const { service } = setup;
  // This home's access settings reach no service, so only the service is shown.
  if (service.otherBaseDir !== undefined) {
    return [
      `  ${"Service".padEnd(15)}installed for another T3 home · ${service.otherBaseDir}`,
      "",
      `Pass \`${BootService.formatBootServiceBaseDirOption(service.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const rows: ReadonlyArray<readonly [string, string]> = [
    [
      "Service",
      !service.supported
        ? "unavailable"
        : service.installed
          ? `installed · t3@${service.installedVersion ?? packageJson.version}${
              service.startFailure !== undefined
                ? " · does not start"
                : service.problems?.includes("service-stopped") === true
                  ? " · not running"
                  : ""
            }`
          : "not installed",
    ],
    ...(setup.gateway
      ? []
      : [
          [
            "Local network",
            setup.host !== undefined
              ? `overridden · T3CODE_HOST=${setup.host}`
              : setup.lanFromOldDefault
                ? "on · kept from an older install"
                : setup.lan
                  ? "on · pairing code only"
                  : "off",
          ] as const,
        ]),
  ];
  const notes = [
    ...(service.startFailure?.reason === undefined ? [] : [service.startFailure.reason]),
    ...(setup.ignored.length === 0
      ? []
      : [`${setup.ignored.join(", ")} in service.env does nothing. ${NO_NETWORK_PORT}`]),
    ...(setup.host === undefined && setup.lan
      ? ["Anyone on your LAN or tailnet can reach the port. A pairing code is the only lock."]
      : []),
    ...(setup.lanFromOldDefault
      ? [`Older installs keep LAN access on. Turn it off: \`${hints.upNoLan}\`.`]
      : []),
  ];
  return [
    ...rows.map(([label, value]) => `  ${label.padEnd(15)}${value}`),
    ...(notes.length === 0 ? [] : ["", ...notes]),
  ].join("\n");
};

/** A paragraph of its own: agents that can't run here, or a gateway that is too old. */
const formatNote = (note: Option.Option<string>) =>
  Option.match(note, { onNone: () => "", onSome: (message) => `\n\n${message}` });

const formatNextSteps = (
  { lan, gateway }: Pick<Setup, "lan" | "gateway">,
  serviceInstalled: boolean,
  hints: Hints,
) =>
  lan || gateway
    ? `Run \`${hints.pair}\`. Use the code on your other device.`
    : serviceInstalled
      ? "Remote access is off. T3 Code still runs here in the background."
      : `Remote access is off. Run \`${hints.run}\` to use T3 Code here.`;

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const setUp = Effect.fn("cli.up")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly lan: Option.Option<boolean>;
  readonly yes: boolean;
}) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* BootService.BootService;
  const baseDirArgs = baseDirArgsOf(flags.baseDir);
  const hints = yield* resolveHints(flags.baseDir);
  const before = yield* readSetup();
  // Before any question or write: install would refuse only after both.
  if (before.service.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: before.service.otherBaseDir,
      baseDir,
    });
  }

  const { gateway } = before;
  if (gateway) yield* refuseNetworkOptions({ "--lan": Option.contains(flags.lan, true) });

  const interactive = !flags.yes && interactiveTerminal();
  let lan = Option.getOrElse(flags.lan, () => before.lan);
  if (gateway) {
    lan = false;
  } else if (Option.isNone(flags.lan) && interactive) {
    if (before.service.installed)
      yield* Console.log(`Current setup\n${formatSetup(before, hints)}\n`);
    const picked = yield* Prompt.run(
      Prompt.Confirm({
        message:
          "Allow connections from your local network and tailnet? A pairing code is required.",
        initial: before.lan,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(null) }));
    if (picked === null) return yield* Console.log("Nothing changed.");
    lan = picked;
  } else if (Option.isNone(flags.lan) && !flags.yes && !before.service.installed) {
    return yield* new CliError.UserError({
      cause: "routes",
      userMessage:
        "No terminal. Choose access with --lan or --no-lan, or use --yes for the default. See `t3 up --help`.",
    });
  }
  if (lan && !before.lan) {
    const policy = yield* ManagedPolicy.ManagedPolicy;
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      return yield* ManagedLimits.refuseRemoteClients(policy);
    }
  }
  // Nothing to run in the background, but LAN access left on still gets turned off.
  if (!before.service.installed && !lan && !gateway) {
    if (before.lan) yield* CliService.writeServiceEnv(baseDir, { T3CODE_LAN: "false" });
    return yield* Console.log(formatNextSteps({ lan, gateway }, false, hints));
  }
  const { installedVersion } = before.service;
  const newer =
    installedVersion !== undefined &&
    compareExactServiceVersions(installedVersion, packageJson.version) > 0;
  // Asked before anything changes, so a declined restart leaves service.env
  // matching what the running service read when it started.
  // A stopped service of this version is not current, so reconcile starts it;
  // a newer one is left alone and needs this restart to start.
  const stopped = before.service.problems?.includes("service-stopped") === true;
  // A running service reads T3CODE_LAN only when it starts.
  const restart =
    before.service.installed &&
    (before.service.current || newer) &&
    (lan !== before.lan || stopped);
  // An older or broken service is reinstalled, which restarts it too.
  const update = before.service.installed && !before.service.current && !newer && !stopped;
  if ((restart || update) && interactive && !stopped) {
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: update
          ? "Update and restart T3 Code? Running agent turns will stop."
          : "Apply changes and restart? Running agent turns will stop.",
        initial: true,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) return yield* Console.log("Nothing changed.");
  }

  const previousLan = (yield* CliService.readServiceEnv(baseDir)).entries.T3CODE_LAN;
  // Also with no service manager: the file records the choice that `t3 status` shows.
  if (!gateway) yield* CliService.writeServiceEnv(baseDir, { T3CODE_LAN: String(lan) });
  // When the service step fails, an installed service still runs with the old
  // value, so the file goes back to match it.
  const restoreServiceEnv =
    before.service.installed && !gateway
      ? CliService.writeServiceEnv(baseDir, { T3CODE_LAN: previousLan })
      : Effect.void;
  // A failed update or restart may still have started the service with the new
  // settings, so restart it once more on the old ones.
  const rollBack =
    before.service.installed && !gateway
      ? restoreServiceEnv.pipe(Effect.andThen(service.restart.pipe(Effect.ignore)))
      : Effect.void;
  if (before.host !== undefined) {
    yield* Console.warn(
      `T3CODE_HOST=${before.host} in service.env overrides the network choice. Remove it to apply it.`,
    );
  }

  const printServeCommand = Effect.fn(function* (reason: string) {
    const { command } = yield* resolveHostCliCommand("serve", [
      ...baseDirArgs,
      // Explicit either way, so a T3CODE_LAN in the shell cannot override the choice.
      ...(gateway ? [] : [lan ? "--lan" : "--no-lan"]),
    ]);
    yield* Console.log(`${reason} Keep this command running:\n  ${command}`);
    // A host wins over --lan and --no-lan, as it does in service.env.
    const shellHost = (yield* HostProcess.Environment).T3CODE_HOST;
    if (shellHost !== undefined && !gateway) {
      yield* Console.warn(
        `T3CODE_HOST=${shellHost} in this shell overrides that choice. Unset it before you run the command.`,
      );
    }
  });
  if (!before.service.supported) {
    yield* printServeCommand("Background service unavailable.");
  } else {
    if (newer) {
      yield* Console.log(`Keeping installed service version t3@${installedVersion}.`);
    }
    if (update && !interactive) {
      yield* Console.log("Updating T3 Code. Running agent turns will stop.");
    }
    const progress = createUpdateProgress();
    const result = newer
      ? ({ changed: false } as const)
      : yield* CliService.reconcileService({ onProgress: progress.report }).pipe(
          Effect.ensuring(Effect.sync(progress.finish)),
          Effect.catchTags({
            BootServicePrerequisiteError: (error) => Effect.succeed({ failed: error.message }),
            BootServiceUnsupportedError: (error) => Effect.succeed({ failed: error.message }),
          }),
          Effect.tapError(() => rollBack),
        );
    if ("failed" in result && before.service.installed) {
      // The old service still runs, so a foreground server would clash with it.
      yield* restoreServiceEnv;
      yield* Console.log(
        `Service setup failed: ${result.failed} Fix that, then run \`${hints.up}\` again.`,
      );
    } else if ("failed" in result) {
      yield* printServeCommand(`Service setup failed: ${result.failed}`);
    } else if (result.changed) {
      yield* Console.log(CliService.formatServiceChange(result));
    } else if (restart) {
      if (!interactive && !stopped) {
        yield* Console.log("Restarting T3 Code. Running agent turns will stop.");
      }
      const outcome = yield* service.restart.pipe(Effect.tapError(() => rollBack));
      if (outcome === "starting") yield* Console.log(CliService.STILL_STARTING);
      if (outcome === "queued") {
        yield* Console.log("Restart queued. This session will disconnect.");
      }
      if (outcome === "skipped") {
        yield* Console.log(
          "The installed service was not restarted. Run `t3 service status` to see why.",
        );
      }
    }
  }

  const after = yield* readSetup();
  yield* Console.log(
    // From what took effect: a failed service step can undo a choice.
    `\nThis machine\n${formatSetup(after, hints)}${formatNote(yield* hostAgentsUnavailable(yield* ServerConfig.ServerConfig))}\n\n${formatNextSteps(
      after,
      after.service.installed,
      hints,
    )}`,
  );
});

/** Only what readSetup and setUp read: no database. */
const runUpCommand = Effect.fn("cli.up.run")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string> },
  run: Effect.Effect<
    A,
    E,
    | BootService.BootService
    | ServerConfig.ServerConfig
    | ManagedPolicy.ManagedPolicy
    | ChildProcessSpawner.ChildProcessSpawner
    | Prompt.Environment
    | Signature.Signature
  >,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  return yield* run.pipe(
    Effect.provide(
      Layer.merge(CliService.layer(config), ManagedPolicy.layer).pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

export const upCommand = Command.make("up", {
  ...projectLocationFlags,
  lan: networkFlag(
    Flag.Boolean("lan").pipe(
      Flag.withDescription(
        "Allow LAN and tailnet connections. Anyone there can reach the port; a pairing code is the only lock. Turn off with --no-lan.",
      ),
      Flag.optional,
    ),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. Keep the access settings. A restart stops running agent turns.",
    ),
    Flag.withDefault(false),
  ),
  // Scripts written for upstream T3 Code pass this; they get a reason, not an unknown flag.
  connect: Flag.Boolean("connect").pipe(Flag.withHidden, Flag.optional),
}).pipe(
  Command.withShortDescription(
    GATEWAY_BUILD
      ? "Set up the T3 Code background service."
      : "Set up remote access and the T3 Code background service.",
  ),
  Command.withDescription(
    GATEWAY_BUILD
      ? "Set up the T3 Code background service. Connect other devices with `t3 pair`. Without a terminal, a needed restart runs without asking and stops running agent turns."
      : "Set up remote access and the T3 Code background service. An access flag skips the question. Without a terminal, a needed restart runs without asking and stops running agent turns.",
  ),
  Command.withExamples([
    ...(GATEWAY_BUILD
      ? [{ command: "t3 up", description: "Set up the background service." }]
      : [
          { command: "t3 up", description: "Choose remote access." },
          { command: "t3 up --lan", description: "Allow LAN access with pairing codes." },
          { command: "t3 up --no-lan", description: "Stop LAN access." },
        ]),
    { command: "t3 up --yes", description: "Take the defaults with no questions." },
    { command: "t3 status --json", description: "Read the settings from a script." },
  ]),
  Command.withHandler((flags) =>
    Option.isSome(flags.connect)
      ? Effect.fail(
          new CliError.UserError({
            cause: "--connect",
            userMessage: "T3 Connect was removed from F10 Code.",
          }),
        )
      : runUpCommand(flags, setUp(flags)),
  ),
);

/**
 * Asked of f10-gateway itself, never the fenced server's view (a fenced process must not decide
 * what the host's fence line says). None on installs without a gateway.
 */
const readGateway = Effect.fn("cli.status.read_gateway")(function* () {
  if (!(yield* gatewayRequired)) return Option.none<GatewayView>();
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return Option.some<GatewayView>(
    yield* resolveGatewayBinary(baseDir).pipe(
      Effect.flatMap((gateway) =>
        gatewayStatus({ gateway, stateDir: gatewayStateDir(path, baseDir) }),
      ),
      Effect.map((status) => ({ status })),
      Effect.catch((error) =>
        Effect.succeed({
          error:
            "reason" in error && isGatewayNotRunning(error)
              ? NOT_RUNNING
              : printable(error.message),
        }),
      ),
      Effect.provide(ProcessRunner.layer),
    ),
  );
});

/** What to do about a gateway that is not the one of the server it runs. */
const readGatewayAdvice = Effect.fn("cli.status.read_gateway_advice")(function* (
  baseDirFlag: Option.Option<string>,
  { service }: Setup,
  gateway: Option.Option<GatewayView>,
) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const { document } = yield* ManagedPolicy.ManagedPolicy;
  const servesThisHome = service.installed && service.otherBaseDir === undefined;
  const running = Option.getOrUndefined(gateway);
  const answers = running !== undefined && "status" in running;
  const served = servesThisHome ? service.installedVersion : undefined;
  return Option.fromUndefinedOr(
    yield* gatewayAdvice({
      baseDir,
      // An update from the app moves the service and leaves this command behind.
      version:
        served !== undefined && compareExactServiceVersions(served, packageJson.version) > 0
          ? served
          : packageJson.version,
      entryPath: yield* HostProcess.ExecutablePath,
      releaseBaseUrl: yield* updateReleaseBaseUrl(document),
      restart: servesThisHome
        ? {
            command: (yield* resolveHostCliCommand("service restart", baseDirArgsOf(baseDirFlag)))
              .command,
          }
        : answers
          ? "foreground"
          : undefined,
      ...(answers
        ? {
            gatewayVersion: running.status.gatewayVersion,
            warnings: running.status.warnings,
          }
        : {}),
    }),
  );
});

const NOT_RUNNING = "not running";

type GatewayView = { readonly status: RtcGatewayStatus } | { readonly error: string };

const formatGateway = (view: GatewayView) =>
  "status" in view
    ? formatGatewayStatus(view.status, "Gateway")
    : `  ${"Gateway".padEnd(15)}${view.error}`;

/** `t3 status --json`, for scripts and agents. */
const setupJson = (
  setup: Setup,
  gateway: Option.Option<GatewayView>,
  agentsUnavailable: Option.Option<string>,
  advice: Option.Option<string>,
) =>
  JSON.stringify(
    {
      agentsUnavailable: Option.getOrNull(agentsUnavailable),
      gatewayAdvice: Option.getOrNull(advice),
      gateway: Option.getOrNull(gateway),
      service: {
        supported: setup.service.supported,
        installed: setup.service.installed,
        installedVersion: setup.service.installedVersion ?? null,
        otherBaseDir: setup.service.otherBaseDir ?? null,
        startFailure: setup.service.startFailure?.reason ?? null,
      },
      lan: {
        enabled: setup.lan,
        inheritedDefault: setup.lanFromOldDefault,
        hostOverride: setup.host ?? null,
      },
    },
    null,
    2,
  );

export const statusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the settings as JSON. Does not test connections."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show service setup and remote access settings."),
  Command.withExamples([
    { command: "t3 status", description: "Show the settings." },
    { command: "t3 status --json", description: "Print them for scripts and agents." },
  ]),
  Command.withHandler(
    Effect.fn("cli.status")(function* (flags) {
      // Its sandbox has neither the service nor what runs VMs, so every line would be wrong.
      if (yield* HostProcess.InFlatpak) return yield* new GatewayInFlatpakError();
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: flags.json,
      });
      // Only what readSetup reads: no database.
      const [setup, gateway, advice] = yield* Effect.gen(function* () {
        const [setup, gateway] = yield* Effect.all([readSetup(), readGateway()]);
        return [setup, gateway, yield* readGatewayAdvice(flags.baseDir, setup, gateway)] as const;
      }).pipe(
        Effect.provide(
          Layer.merge(CliService.layer(config), ManagedPolicy.layer).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
          ),
        ),
      );
      const agentsUnavailable = yield* hostAgentsUnavailable(config);
      if (flags.json)
        return yield* Console.log(setupJson(setup, gateway, agentsUnavailable, advice));
      const hints = yield* resolveHints(flags.baseDir);
      if (setup.service.startFailure !== undefined) {
        // Nothing but the reason helps, and the gateway can't be asked.
        return yield* Console.log(
          `This machine\n${formatSetup(setup, hints)}\n\nFix that, then run \`${hints.install}\`.`,
        );
      }
      const machine = [
        formatSetup(setup, hints),
        ...Option.toArray(Option.map(gateway, formatGateway)),
      ]
        .join("\n")
        .concat(formatNote(advice), formatNote(agentsUnavailable));
      yield* Console.log(
        setup.service.otherBaseDir !== undefined
          ? `This machine\n${machine}`
          : setup.gateway
            ? `This machine\n${machine}\n\n${
                Option.exists(gateway, (view) => "error" in view && view.error === NOT_RUNNING)
                  ? yield* CliService.describeNotRunning(setup.service, flags.baseDir)
                  : `Connect another device: \`${hints.pair}\`.`
              }`
            : `This machine\n${machine}\n\nChange access: \`${hints.up}\`.`,
      );
    }),
  ),
);
