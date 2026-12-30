import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";

import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { execUnderGateway, GATEWAY_BUILD, startsGateway } from "../gateway/gatewayEntry.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runServer } from "../serverStartup.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { ignoredNetworkSettings, NO_NETWORK_PORT, refuseNetworkOptions } from "./noNetworkPort.ts";
import { markServerRunning } from "./serverStop.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // The desktop starts its backend under its own gateway.
  const desktop = Option.contains(flags.mode, "desktop") || Option.isSome(flags.bootstrapFd);
  if (yield* startsGateway({ desktop })) {
    yield* refuseNetworkOptions({
      "--host": Option.isSome(flags.host),
      "--port": Option.isSome(flags.port),
      "--lan": Option.contains(flags.lan, true),
      "--tailscale-serve": Option.contains(flags.tailscaleServeEnabled, true),
      "--tailscale-serve-port": Option.isSome(flags.tailscaleServePort),
    });
    const ignored = ignoredNetworkSettings(yield* HostProcess.Environment);
    if (ignored.length > 0) {
      yield* Console.warn(`${ignored.join(", ")} in this shell does nothing. ${NO_NETWORK_PORT}`);
    }
  }
  // Before anything else: the gateway starts this command again as its child, same PID.
  const t3Home = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(Option.orElse(flags.baseDir, () => t3Home)),
  );
  yield* execUnderGateway({
    baseDir,
    nodeStateDir: (yield* ServerConfig.deriveServerPaths(baseDir, undefined)).stateDir,
    desktop,
  });
  // First: a supervisor can also stop the server while it is still starting.
  yield* markServerRunning;
  const platform = yield* HostProcess.Platform;
  // Before config resolution, which claims a port and creates directories. serverStartup.ts loads
  // the application later, while the login shell runs. Windows has no login shell to wait for, and
  // loading modules beside its registry PATH read can use up that read's timeout.
  const [DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([
      import("../persistence/DatabaseMaintenance.ts"),
      platform === "win32" ? import("../server.ts") : undefined,
    ]),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const config = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
  // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
  if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
    return yield* new CliError.UserError({
      cause:
        "Project paths cannot end in whitespace. Rename the folder or start T3 Code from another directory.",
    });
  }
  const run = Effect.raceFirst(
    DatabaseMaintenance.withReclaimOnExit(
      config,
      runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config)),
    ),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  );
  const stopping =
    config.mode !== "desktop" || config.desktopBootstrapToken === undefined
      ? run
      : stopOnLauncherLoss(run).pipe(
          Effect.catchTags({
            MigrationError: (cause) =>
              Effect.fail(
                cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause,
              ),
          }),
        );
  return yield* stopOnHangup(stopping);
});

// Session scopes and closing terminals send SIGHUP, whose default exit would skip the shutdown
// that hibernates VMs. Stop as a SIGTERM would: runMain's listener interrupts the server.
const stopOnHangup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const onHangup = () => void process.emit("SIGTERM");
      process.on("SIGHUP", onHangup);
      return onHangup;
    }),
    () => effect,
    (onHangup) => Effect.sync(() => void process.off("SIGHUP", onHangup)),
  );

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "t3 --help" for commands or an explicit path such as "t3 ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `t3`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run T3 Code in this terminal, with no browser."),
  Command.withDescription(
    GATEWAY_BUILD
      ? "Run T3 Code in this terminal. Connect other devices with `t3 pair`. To run it in the background instead, run `t3 up`."
      : "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
