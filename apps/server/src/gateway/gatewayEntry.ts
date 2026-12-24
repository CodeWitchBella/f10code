// How host entry points reach f10-gateway: the gateway is the parent and passes Node the link on
// fd 8. The gateway binary lives where Node can never write it (design §0.1, §9.5): the `.deb`'s
// root-owned copy, or `<home>/gateway/bin/f10-gateway`, which only the installer and the gateway
// itself write and the fence hides. Never the copy in a runtime version dir: Node writes that one.
import * as NodeURL from "node:url";

import { DEV_GATEWAY } from "@t3tools/host-files/manifest";
import { HOME_DIRECTORY_NAME, installerCommand } from "@t3tools/shared/distribution";
import { hostPathWord } from "@t3tools/shared/hostPath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { GATEWAY_FD_ENV } from "./gatewayFd.ts";

export const GATEWAY_BINARY_NAME = "f10-gateway";
/** The link's fd on every install (fds 3–7 are the desktop's). */
const GATEWAY_LINK_FD = 8;
/** Where the `f10code-server` package puts `t3` and `f10-gateway`; updates come from apt. */
export const DEB_INSTALL_DIR = "/usr/lib/f10code-server";

/** The gateway's own state, beside Node's `userdata` and hidden from Node by the fence. */
export const gatewayStateDir = (path: Path.Path, baseDir: string) => path.join(baseDir, "gateway");

/** The archive install's gateway (`f10-gateway service.rs` `installed_gateway`). */
const installedGatewayPath = (path: Path.Path, baseDir: string) =>
  path.join(gatewayStateDir(path, baseDir), "bin", GATEWAY_BINARY_NAME);

/** `f10-gateway run …` arguments that start `command` as Node with the link on fd 8. */
export const gatewayRunArgs = (input: {
  readonly gatewayStateDir: string;
  readonly nodeStateDir: string;
  readonly command: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  "run",
  "--link-fd",
  String(GATEWAY_LINK_FD),
  "--state",
  input.gatewayStateDir,
  "--node-state",
  input.nodeStateDir,
  "--",
  ...input.command,
];

/** Packaged Linux servers run only under a gateway (server.ts refuses otherwise). */
export const gatewayRequired = Effect.gen(function* () {
  return ServerConfig.packaged && (yield* HostProcess.Platform) === "linux";
});

/** [`gatewayRequired`] for command help, which is built before any service. */
export const GATEWAY_BUILD =
  ServerConfig.packaged && HostProcess.Platform.defaultValue() === "linux";

/** The running `t3`, symlinks resolved. */
const runningEntry = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const argv = yield* HostProcess.Arguments;
  const execPath = yield* HostProcess.ExecutablePath;
  const entry = (yield* HostProcess.IsExecutable) ? execPath : (argv[1] ?? execPath);
  return yield* fs.realPath(entry).pipe(Effect.orElseSucceed(() => entry));
});

/** The running `t3` is the `f10code-server` package's: no pinned runtime, no self-update. */
export const runningFromDeb = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.dirname(yield* runningEntry) === DEB_INSTALL_DIR;
});

/** This install's gateway, whether or not it exists yet. */
export const gatewayBinaryPath = Effect.fn("gateway.binaryPath")(function* (baseDir: string) {
  const path = yield* Path.Path;
  return (yield* runningFromDeb)
    ? path.join(DEB_INSTALL_DIR, GATEWAY_BINARY_NAME)
    : installedGatewayPath(path, baseDir);
});

export class GatewayMissingError extends Schema.TaggedError<GatewayMissingError>()(
  "GatewayMissingError",
  {
    path: Schema.String,
    /** The home to install into, when it isn't the installer's default. */
    home: Schema.optional(Schema.String),
  },
) {
  override get message() {
    const home = this.home === undefined ? undefined : hostPathWord(this.home);
    const command = installerCommand(undefined, "", home ? [`T3CODE_HOME=${home}`] : []);
    const unquotable = home === null ? " Set T3CODE_HOME to this home first." : "";
    return `f10-gateway is not installed at ${this.path}. Install F10 again in a terminal on this machine: ${command}${unquotable}`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** A command started in the Flatpak gets a sandbox of its own, apart from the running app's. */
export class GatewayInFlatpakError extends Schema.TaggedError<GatewayInFlatpakError>()(
  "GatewayInFlatpakError",
  {},
) {
  override get message() {
    return "Commands inside the Flatpak can't reach F10 Code's gateway, so pair devices and check remote access in the app instead, under Settings → Sharing & access.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** This install's gateway; a development build may name one in F10_GATEWAY_BIN. */
export const resolveGatewayBinary = Effect.fn("gateway.resolveBinary")(function* (baseDir: string) {
  const named = (yield* HostProcess.Environment).F10_GATEWAY_BIN?.trim();
  if (!ServerConfig.packaged && named) return named;
  if (yield* HostProcess.InFlatpak) return yield* new GatewayInFlatpakError();
  const fs = yield* FileSystem.FileSystem;
  const gateway = yield* gatewayBinaryPath(baseDir);
  if (!(yield* fs.exists(gateway).pipe(Effect.orElseSucceed(() => false)))) {
    const defaultHome = (yield* Path.Path).join(
      yield* HostProcess.HomeDirectory,
      HOME_DIRECTORY_NAME,
    );
    return yield* new GatewayMissingError({
      path: gateway,
      ...(baseDir === defaultHome ? {} : { home: baseDir }),
    });
  }
  return gateway;
});

/** A dev server's gateway: F10_GATEWAY_BIN, else the checkout's `vp run gateway` out-link. */
export const devGatewayBinary = Effect.gen(function* () {
  if (ServerConfig.packaged) return yield* Effect.die("A packaged server has no dev gateway");
  const named = (yield* HostProcess.Environment).F10_GATEWAY_BIN?.trim();
  return named || NodeURL.fileURLToPath(DEV_GATEWAY);
});

/**
 * The gateway refuses a `--state` through a symlink (a symlinked `T3CODE_HOME`, or Silverblue's
 * /home → /var/home), so pass both dirs resolved, created first as the desktop does. On failure
 * the path goes through unresolved and the gateway names the problem.
 */
const resolveGatewayStateDirs = Effect.fn("gateway.resolveStateDirs")(function* (input: {
  readonly gatewayStateDir: string;
  readonly nodeStateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const real = (dir: string, mode?: number) =>
    fs.makeDirectory(dir, { recursive: true, ...(mode === undefined ? {} : { mode }) }).pipe(
      Effect.andThen(fs.realPath(dir)),
      Effect.orElseSucceed(() => dir),
    );
  return {
    gatewayStateDir: yield* real(input.gatewayStateDir, 0o700),
    nodeStateDir: yield* real(input.nodeStateDir),
  };
});

/** This process's command line, as the gateway runs it again: a SEA binary has no script. */
const reexecCommand = Effect.gen(function* () {
  const argv = yield* HostProcess.Arguments;
  const execPath = yield* HostProcess.ExecutablePath;
  return (yield* HostProcess.IsExecutable)
    ? [execPath, ...argv.slice(2)]
    : [execPath, ...process.execArgv, ...argv.slice(1)];
});

/**
 * This `serve`/`start` is about to become f10-gateway's child: none of the callers that bring their
 * own gateway, the gateway's child included.
 */
export const startsGateway = Effect.fn("gateway.startsGateway")(function* (input: {
  readonly desktop: boolean;
}) {
  if (!(yield* gatewayRequired) || input.desktop) return false;
  const env = yield* HostProcess.Environment;
  return env[GATEWAY_FD_ENV] === undefined && env[SERVICE_LAUNCHER_CONTEXT_ENV] === undefined;
});

/**
 * A foreground `serve`/`start` on a packaged Linux install becomes the gateway's child with the
 * same PID: this process execs `f10-gateway run … -- <this command>`, which execs Node back with
 * the link. A service launcher's child and the desktop's backend get their gateway from their
 * parent instead, and a process already under one has the link.
 */
export const execUnderGateway = Effect.fn("gateway.execUnderGateway")(function* (input: {
  readonly baseDir: string;
  readonly nodeStateDir: string;
  readonly desktop: boolean;
}) {
  if (!(yield* startsGateway(input))) return;
  const env = yield* HostProcess.Environment;
  const argv = yield* gatewayExecArgv(input);
  const execve = process.execve;
  if (execve === undefined) return yield* Effect.die("process.execve needs Node 22.15 or newer");
  return yield* Effect.sync(() => execve(argv[0], argv, env));
});

/** The argv `execUnderGateway` execs: this install's gateway running this command as Node. */
export const gatewayExecArgv = Effect.fn("gateway.execArgv")(function* (input: {
  readonly baseDir: string;
  readonly nodeStateDir: string;
}) {
  const gateway = yield* resolveGatewayBinary(input.baseDir);
  const args = gatewayRunArgs({
    ...(yield* resolveGatewayStateDirs({
      gatewayStateDir: gatewayStateDir(yield* Path.Path, input.baseDir),
      nodeStateDir: input.nodeStateDir,
    })),
    command: yield* reexecCommand,
  });
  return [gateway, ...args] as const;
});
