// How host entry points start Node under f10-gateway: the gateway is the parent and passes
// Node the link on fd 8. Packaged installs ship the gateway beside the server executable.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { GATEWAY_FD_ENV } from "./gatewayFd.ts";

const GATEWAY_BINARY_NAME = "f10-gateway";
/** The link's fd on every install (fds 3–7 are the desktop's). */
const GATEWAY_LINK_FD = 8;

/** The gateway that ships beside `entryPath` (archive version dir, `.deb` lib dir). */
export const gatewayBeside = (path: Path.Path, entryPath: string) =>
  path.join(path.dirname(entryPath), GATEWAY_BINARY_NAME);

/** The gateway's own state, beside Node's `userdata` and hidden from Node by the fence. */
export const gatewayStateDir = (path: Path.Path, baseDir: string) => path.join(baseDir, "gateway");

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

export class GatewayMissingError extends Schema.TaggedError<GatewayMissingError>()(
  "GatewayMissingError",
  { path: Schema.String },
) {
  override get message() {
    return `f10-gateway is missing at ${this.path}. Reinstall F10.`;
  }
}

/** The gateway beside this executable; a development build may name one in F10_GATEWAY_PATH. */
export const resolveGatewayBinary = Effect.fn("gateway.resolveBinary")(function* () {
  const env = yield* HostProcess.Environment;
  const dev = env.F10_GATEWAY_PATH?.trim();
  if (!ServerConfig.packaged && dev) return dev;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const argv = yield* HostProcess.Arguments;
  const execPath = yield* HostProcess.ExecutablePath;
  const entry = (yield* HostProcess.IsExecutable) ? execPath : (argv[1] ?? execPath);
  const gateway = gatewayBeside(
    path,
    yield* fs.realPath(entry).pipe(Effect.orElseSucceed(() => entry)),
  );
  if (!(yield* fs.exists(gateway).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new GatewayMissingError({ path: gateway });
  }
  return gateway;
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
  if (!(yield* gatewayRequired) || input.desktop) return;
  const env = yield* HostProcess.Environment;
  if (env[GATEWAY_FD_ENV] !== undefined || env[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined) return;
  const path = yield* Path.Path;
  const argv = yield* HostProcess.Arguments;
  const execPath = yield* HostProcess.ExecutablePath;
  const sea = yield* HostProcess.IsExecutable;
  const gateway = yield* resolveGatewayBinary();
  const execArgv = process.execArgv;
  const command = sea ? [execPath, ...argv.slice(2)] : [execPath, ...execArgv, ...argv.slice(1)];
  const args = gatewayRunArgs({
    gatewayStateDir: gatewayStateDir(path, input.baseDir),
    nodeStateDir: input.nodeStateDir,
    command,
  });
  const execve = process.execve;
  if (execve === undefined) return yield* Effect.die("process.execve needs Node 22.15 or newer");
  return yield* Effect.sync(() => execve(gateway, [gateway, ...args], env));
});
