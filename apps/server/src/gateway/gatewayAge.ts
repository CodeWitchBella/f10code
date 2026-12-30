// Whether an install's gateway is older than the one its release ships, or replaced but not started.
// `f10 update` and app updates replace only the server, and a gateway that lists no release key never
// replaces itself, so someone has to be told. An unsigned gateway knows no release, only its own hash.
import type { RtcGatewayWarning } from "@t3tools/contracts/rtcAuth";
import {
  HOME_DIRECTORY_NAME,
  installerCommand,
  isOlderRelease,
  isReleaseAtLeast,
  isReleaseVersion,
  RELEASE_FEED_URL,
} from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest has no incremental hash, and this file is tens of MB.
import * as NodeCrypto from "node:crypto";

import { hostShellWord } from "../cli/invocation.ts";
import { findPosixLauncher, pinnedRuntimeVersionsDir } from "../cloud/pinnedRuntime.ts";
import {
  GATEWAY_BINARY_NAME,
  gatewayBinaryPath,
  gatewayStateDir,
  runningFromDeb,
} from "./gatewayEntry.ts";

/** What a gateway without a signed release calls itself: the start of its own sha256. */
const UNSIGNED_BUILD = /^build-([0-9a-f]{12})$/;

/** What every gateway from before that called itself. */
const UNNAMED_BUILD = "0.1.0";

/**
 * Nightly 876's and 906's gateways, installed before the installer wrote down the version. No
 * release with this code ships an older one.
 */
const FIRST_BUILDS = ["e034c8df0183", "74b1e94a9c69"];

/** Beside the gateway, where the fence keeps the server out: `<sha256> <version>`, by the installer. */
const INSTALLED_VERSION_FILE = "installed-version";

/** Several times a gateway's size. The server can write the release's copy, a huge one too. */
const MAX_GATEWAY_BYTES = 64 << 20;

/** Undefined for anything but a file of a sane size. */
const fileSize = Effect.fn("gateway.fileSize")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.map(({ type, size }) =>
      type === "File" && size <= MAX_GATEWAY_BYTES ? Number(size) : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

const sha256 = Effect.fn("gateway.sha256")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const hash = NodeCrypto.createHash("sha256");
    yield* Stream.runForEach(fs.stream(file, { bytesToRead: MAX_GATEWAY_BYTES }), (chunk) =>
      Effect.sync(() => void hash.update(chunk)),
    );
    return Hex.encode(hash.digest());
  },
  Effect.orElseSucceed(() => undefined),
);

/** Release `version`'s copy. Only an archive install has one: apt and the Flatpak bring their own. */
const shippedGateway = Effect.fn("gateway.shipped")(function* (baseDir: string, version: string) {
  const path = yield* Path.Path;
  return path.join(pinnedRuntimeVersionsDir(path, baseDir), version, GATEWAY_BINARY_NAME);
});

/**
 * Whether the running gateway is known to be older than release `version`'s. The server can't read
 * the installed version, so it knows this only for gateways from before that was written down.
 */
export const runningGatewayIsOlder = Effect.fn("gateway.runningIsOlder")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly gatewayVersion: string;
}) {
  const build = UNSIGNED_BUILD.exec(input.gatewayVersion)?.[1];
  const first = build !== undefined && FIRST_BUILDS.includes(build);
  if (input.gatewayVersion !== UNNAMED_BUILD && !first) return false;
  const shipped = yield* shippedGateway(input.baseDir, input.version);
  if ((yield* fileSize(shipped)) === undefined) return false;
  const hash = yield* sha256(shipped);
  return hash !== undefined && (build === undefined || !hash.startsWith(build));
});

const Program = Schema.Struct({
  sha256: Schema.String,
  version: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeUpdateRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ current: Program, trial: Schema.optionalKey(Schema.NullOr(Program)) }),
  ),
);
const decodeSignedRelease = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      files: Schema.Array(Schema.Struct({ sha256: Schema.String })),
    }),
  ),
);

/**
 * Which release the installed gateway is from. Every record names a hash, so one that an update or
 * another install left behind doesn't count. `updatesItself`: only gateways that take signed
 * releases write `update.json` (`update/record.rs`) or come with a signed description.
 */
const installedRelease = Effect.fn("gateway.installedRelease")(function* (
  stateDir: string,
  binDir: string,
  hash: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (dir: string, file: string) => fs.readFileString(path.join(dir, file));
  const update = yield* read(stateDir, "update.json").pipe(
    Effect.flatMap(decodeUpdateRecord),
    Effect.map(({ current, trial }) =>
      [current, trial].find((program) => program?.sha256 === hash),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (update) return { updatesItself: true, version: update.version ?? undefined };
  const signed = yield* read(binDir, "gateway-release.json").pipe(
    Effect.flatMap(decodeSignedRelease),
    Effect.orElseSucceed(() => undefined),
  );
  if (signed?.files.some((file) => file.sha256 === hash)) {
    return { updatesItself: true, version: signed.version };
  }
  const [recorded, version] = (yield* read(binDir, INSTALLED_VERSION_FILE).pipe(
    Effect.orElseSucceed(() => ""),
  ))
    .trim()
    .split(" ");
  return { updatesItself: false, version: recorded === hash ? version : undefined };
});

/** One word in bash, zsh and fish once quoted, and nothing a terminal acts on. */
const isPlain = (value: string) => !/[\\\p{C}\p{Zl}\p{Zp}\uFFFD]/u.test(value);

/** The installer run again as this install was set up, or it would make a second one. */
const reinstallCommand = Effect.fn("gateway.reinstallCommand")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly entryPath: string;
  readonly releaseBaseUrl: string | undefined;
  readonly gatewayVersion?: string;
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
  const settings = Object.entries({
    T3CODE_HOME: input.baseDir === path.join(home, HOME_DIRECTORY_NAME) ? undefined : input.baseDir,
    T3CODE_INSTALL_BIN_DIR: binDir === realDefaultBin ? undefined : binDir,
    T3CODE_RELEASE_BASE_URL: !feed || feed === RELEASE_FEED_URL ? undefined : feed,
  }).flatMap(([name, value]) => (value === undefined ? [] : [{ name, value }]));
  // A mirror's query or login can hold its access token.
  const shown = ({ name, value }: (typeof settings)[number]) =>
    isPlain(value) && !(name === "T3CODE_RELEASE_BASE_URL" && /[?@]/.test(value));
  return {
    command: installerCommand(
      input.version,
      input.gatewayVersion,
      settings.filter(shown).map(({ name, value }) => `${name}=${hostShellWord("linux", value)}`),
    ),
    leftOut: settings.filter((setting) => !shown(setting)).map(({ name }) => name),
  };
});

/** How the installed gateway gets to run. */
export type GatewayRestart =
  | { readonly command: string }
  /** A server that no service runs. */
  | "foreground";

const restartSteps = (restart: GatewayRestart | undefined) => {
  if (restart === undefined) return { after: "", stops: "", lines: [] };
  if (restart !== "foreground" && isPlain(restart.command)) {
    return {
      after: "",
      stops: " The restart stops running agent turns.",
      lines: [`  ${restart.command}`],
    };
  }
  return {
    after:
      restart === "foreground"
        ? "stop f10 serve and start it again"
        : "restart the background service",
    stops: " That stops running agent turns.",
    lines: [],
  };
};

/** The installer's command, then how to start what it installed. */
const reinstallSteps = Effect.fn("gateway.reinstallSteps")(function* (
  input: Parameters<typeof reinstallCommand>[0] & { readonly restart: GatewayRestart | undefined },
) {
  const { command, leftOut } = yield* reinstallCommand(input);
  const { after, stops, lines } = restartSteps(input.restart);
  return [
    `run this on this computer${after && `, then ${after}`}.${stops}`,
    ...(leftOut.length === 0
      ? []
      : [
          `The command lacks settings of this install. Add them before the last word, sh: ${leftOut.join(", ")}.`,
        ]),
    `  ${command}`,
    ...lines,
  ].join("\n");
});

/**
 * Warnings of a running gateway that another gateway may end. The fenced server can cause each of
 * them, so on their own they never justify installing an older gateway.
 */
const REPLACE_GATEWAY: ReadonlyArray<RtcGatewayWarning> = [
  "update_failed",
  "gateway_behind",
  "node_incompatible",
];

/**
 * What to tell a user in a terminal when this install's gateway isn't release `version`'s and won't
 * update itself, was replaced but not started, or warns that it needs replacing.
 */
export const gatewayAdvice = Effect.fn("gateway.advice")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  /** The `t3` that the user's launcher runs. */
  readonly entryPath: string;
  readonly releaseBaseUrl: string | undefined;
  readonly restart: GatewayRestart | undefined;
  /** What the running gateway reports. */
  readonly gatewayVersion?: string;
  readonly warnings?: ReadonlyArray<RtcGatewayWarning>;
}) {
  const fromDeb = yield* runningFromDeb;
  const path = yield* Path.Path;
  const program = yield* gatewayBinaryPath(input.baseDir);
  const shipped = yield* shippedGateway(input.baseDir, input.version);
  const [size, shippedSize] = [yield* fileSize(program), yield* fileSize(shipped)];
  if (size === undefined) return undefined;
  const installed = yield* sha256(program);
  if (installed === undefined) return undefined;
  const release = yield* installedRelease(
    gatewayStateDir(path, input.baseDir),
    path.dirname(program),
    installed,
  );
  const { after, stops, lines } = restartSteps(input.restart);

  // apt replaces both, so its gateway is always the one of this release.
  const same = fromDeb || (size === shippedSize && (yield* sha256(shipped)) === installed);
  const firstBuild = FIRST_BUILDS.some((build) => installed.startsWith(build));
  const cannotTell = `F10 Code can't tell whether the gateway (f10-gateway), which other devices connect through, is older than the one from F10 Code ${input.version}. If you went back to an older version or from Nightly to Stable, leave it. Otherwise, run the installer for ${input.version} again to update it.`;
  if (!same && shippedSize !== undefined && !release.updatesItself) {
    const { version } = release;
    if (version === undefined ? firstBuild : isOlderRelease(version, input.version)) {
      return `The gateway (f10-gateway), which other devices connect through, is older than the one in F10 Code ${input.version}, and can't update itself. To update it, ${yield* reinstallSteps(input)}`;
    }
    if (
      version === undefined ||
      (version !== input.version && !isOlderRelease(input.version, version))
    ) {
      return cannotTell;
    }
  }

  const { gatewayVersion } = input;
  if (gatewayVersion === undefined || input.restart === undefined) return undefined;
  const running = UNSIGNED_BUILD.exec(gatewayVersion)?.[1];
  const replaced =
    running !== undefined
      ? !installed.startsWith(running)
      : gatewayVersion === UNNAMED_BUILD ||
        (isReleaseVersion(gatewayVersion) &&
          release.version !== undefined &&
          release.version !== gatewayVersion);
  if (!replaced) {
    if (fromDeb || !input.warnings?.some((warning) => REPLACE_GATEWAY.includes(warning)))
      return undefined;
    const own = [release.version ?? "", gatewayVersion].filter(isReleaseVersion);
    const newer = own.find((version) => isOlderRelease(input.version, version));
    if (newer !== undefined) {
      return `The gateway (f10-gateway) is from ${newer}, which is newer than this F10 Code, ${input.version}. Keep it: an older gateway lacks its security fixes. If devices can't connect, update F10 Code to ${newer} or newer.`;
    }
    const known =
      own.length > 0 && own.every((version) => isReleaseAtLeast(input.version, version));
    if (!known && !firstBuild) return cannotTell;
    return `To install the gateway of F10 Code ${input.version} yourself, ${yield* reinstallSteps(input)}`;
  }
  return [
    `The installed gateway (f10-gateway) isn't running yet: the one before it still is. To switch, ${after || "run this on this computer"}.${stops}`,
    ...lines,
  ].join("\n");
});
