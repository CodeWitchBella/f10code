// Whether an archive install's gateway is older than the one its release ships. `f10 update` and
// app updates replace only the server, and a gateway that lists no release key never replaces
// itself, so someone has to be told. An unsigned gateway knows no release, only its own hash.
import {
  HOME_DIRECTORY_NAME,
  installerCommand,
  RELEASE_FEED_URL,
} from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest has no incremental hash, and this file is tens of MB.
import * as NodeCrypto from "node:crypto";

import { hostShellWord } from "../cli/invocation.ts";
import { findPosixLauncher, pinnedRuntimeVersionsDir } from "../cloud/pinnedRuntime.ts";
import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import {
  GATEWAY_BINARY_NAME,
  gatewayBinaryPath,
  gatewayStateDir,
  runningFromDeb,
} from "./gatewayEntry.ts";

/** What a gateway without a signed release calls itself: the start of its own sha256. */
const UNSIGNED_BUILD = /^build-([0-9a-f]{12})$/;

/** What every gateway from before that called itself, so it is older than any release with this code. */
const UNNAMED_BUILD = "0.1.0";

/** Undefined for anything but a readable file: the server can write a runtime folder. */
const sha256 = Effect.fn("gateway.sha256")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    if ((yield* fs.stat(file)).type !== "File") return undefined;
    const hash = NodeCrypto.createHash("sha256");
    yield* Stream.runForEach(fs.stream(file), (chunk) =>
      Effect.sync(() => void hash.update(chunk)),
    );
    return Hex.encode(hash.digest());
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * Whether the gateway whose sha256 starts with `build` is older than release `version`'s. False
 * where no such release is unpacked: apt, the Flatpak and a checkout bring their own gateway.
 */
const isOlder = Effect.fn("gateway.isOlder")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly build: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const ships = (version: string) =>
    Effect.map(sha256(path.join(versionsDir, version, GATEWAY_BINARY_NAME)), (hash) =>
      hash === undefined ? undefined : hash.startsWith(input.build),
    );
  if ((yield* ships(input.version)) !== false) return false;
  // A downgrade keeps the newer gateway, which works with the older server.
  const versions = yield* fs.readDirectory(versionsDir).pipe(Effect.orElseSucceed(() => []));
  for (const version of versions) {
    if (!isExactServiceVersion(version)) continue;
    if (compareExactServiceVersions(version, input.version) <= 0) continue;
    if (yield* ships(version)) return false;
  }
  return true;
});

/** [`isOlder`] for the running gateway, by the version it reports. A signed one knows by itself. */
export const runningGatewayIsOlder = Effect.fn("gateway.runningIsOlder")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly gatewayVersion: string;
}) {
  // No sha256 starts with "0.1.0".
  const build =
    input.gatewayVersion === UNNAMED_BUILD
      ? UNNAMED_BUILD
      : UNSIGNED_BUILD.exec(input.gatewayVersion)?.[1];
  return build !== undefined && (yield* isOlder({ ...input, build }));
});

/** Among the commands to paste, for a server that no service runs. */
export const FOREGROUND_RESTART = "# then stop f10 serve and start it again";

const Program = Schema.Struct({ sha256: Schema.String });
const decodeUpdateRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ current: Program, trial: Schema.optionalKey(Schema.NullOr(Program)) }),
  ),
);

/** Only a gateway that takes signed releases writes `update.json` (`update/record.rs`). */
const updatesItself = Effect.fn("gateway.updatesItself")(function* (
  stateDir: string,
  hash: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const record = yield* fs
    .readFileString(path.join(stateDir, "update.json"))
    .pipe(Effect.flatMap(decodeUpdateRecord), Effect.option);
  return Option.exists(
    record,
    ({ current, trial }) => current.sha256 === hash || trial?.sha256 === hash,
  );
});

/** The installer run again as this install was set up, or it would make a second one. */
const reinstallCommand = Effect.fn("gateway.reinstallCommand")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly entryPath: string;
  readonly releaseBaseUrl: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const defaultBin = path.join(home, ".local", "bin");
  const launcher = yield* findPosixLauncher({
    launchedAs: input.entryPath,
    versionsDir: pinnedRuntimeVersionsDir(path, input.baseDir),
  });
  const binDir = launcher === undefined ? undefined : path.dirname(launcher);
  const realDefaultBin = yield* fs
    .realPath(defaultBin)
    .pipe(Effect.orElseSucceed(() => defaultBin));
  const feed = input.releaseBaseUrl?.trim();
  const settings = {
    T3CODE_HOME: input.baseDir === path.join(home, HOME_DIRECTORY_NAME) ? undefined : input.baseDir,
    T3CODE_INSTALL_BIN_DIR: binDir === realDefaultBin ? undefined : binDir,
    // A mirror's query or login can hold its access token.
    T3CODE_RELEASE_BASE_URL:
      !feed || feed === RELEASE_FEED_URL || /[?@]/.test(feed) ? undefined : feed,
  };
  return installerCommand(
    input.version,
    "",
    Object.entries(settings).flatMap(([name, value]) =>
      value === undefined ? [] : [`${name}=${hostShellWord("linux", value)}`],
    ),
  );
});

/**
 * What to tell a user in a terminal when this install's gateway is older than release `version`'s and
 * won't update itself, or was replaced but not started. `restart` starts it.
 */
export const gatewayAdvice = Effect.fn("gateway.advice")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  /** The `t3` that the user's launcher runs. */
  readonly entryPath: string;
  readonly releaseBaseUrl: string | undefined;
  readonly restart: string | undefined;
  /** What the running gateway reports. */
  readonly gatewayVersion?: string;
}) {
  if (yield* runningFromDeb) return undefined;
  const installed = yield* sha256(yield* gatewayBinaryPath(input.baseDir));
  if (installed === undefined) return undefined;
  const restart = input.restart === undefined ? [] : [`  ${input.restart}`];
  const stops = input.restart === undefined ? "" : " The restart stops running agent turns.";
  const older = yield* isOlder({ ...input, build: installed });
  const stateDir = gatewayStateDir(yield* Path.Path, input.baseDir);
  if (older && !(yield* updatesItself(stateDir, installed))) {
    return [
      `The gateway (f10-gateway), which other devices connect through, is older than the one in F10 Code ${input.version}, and can't update itself. To update it, run this on this computer.${stops}`,
      `  ${yield* reinstallCommand(input)}`,
      ...restart,
    ].join("\n");
  }
  const { gatewayVersion = "" } = input;
  const running = UNSIGNED_BUILD.exec(gatewayVersion)?.[1];
  const replaced =
    running === undefined
      ? gatewayVersion === UNNAMED_BUILD &&
        (yield* runningGatewayIsOlder({ ...input, gatewayVersion }))
      : !installed.startsWith(running);
  if (restart.length > 0 && replaced) {
    return [
      `The installed gateway (f10-gateway) isn't running yet: an earlier one still is. To switch, run this on this computer.${stops}`,
      ...restart,
    ].join("\n");
  }
  return undefined;
});
