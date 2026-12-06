/**
 * Claude drives: one read-only squashfs per Claude CLI version in `<T3 home>/vm/claude`, holding
 * the guest's `claude` (mounted at /opt/claude). A VM opens its drive at boot, so removing a
 * version never affects a VM that runs it.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient } from "effect/http";

import { findHostTool } from "./availability.ts";
import { ensurePinnedFile, runImageCommand } from "./guestImage.ts";

export const CLAUDE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
/** What a version must look like: it becomes part of a URL and a file name. */
export const CLAUDE_VERSION = /^\d+\.\d+\.\d+$/u;
const DRIVE_SUFFIX = ".sqfs";
const BUILD_PREFIX = ".build-";
// A build directory this old was left by a server that stopped mid-build.
const ABANDONED_BUILD_AGE = Duration.hours(1);
const quiet = () => Effect.void;

/** A Claude CLI build for the guest: its version and the linux-x64 binary's sha256. */
export interface GuestClaude {
  readonly version: string;
  readonly sha256: string;
}

const ClaudeManifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Struct({ "linux-x64": Schema.Struct({ checksum: Schema.String }) }),
  sdkCompat: Schema.optional(
    Schema.Struct({ testedWrapperVersions: Schema.optional(Schema.Array(Schema.String)) }),
  ),
});
export const decodeClaudeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeManifest),
);

/** The guest's Claude from a release's `manifest.json` (the Agent SDK ships its pin's). */
export const guestClaudeFromManifest = (manifest: typeof ClaudeManifest.Type): GuestClaude => ({
  version: manifest.version,
  sha256: manifest.platforms["linux-x64"].checksum,
});

export class ClaudeDriveError extends Schema.TaggedError<ClaudeDriveError>()("ClaudeDriveError", {
  version: Schema.String,
  step: Schema.Literals(["release", "download", "squash", "store"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Getting Claude Code ${this.version} for VMs failed at ${this.step}.`;
  }
}

/**
 * `version`'s linux-x64 build, or undefined when its release doesn't list `sdkVersion` among the
 * Agent SDK versions it was tested with.
 */
export const claudeRelease = Effect.fn("claudeDrives.release")(function* (
  version: string,
  sdkVersion: string,
) {
  if (!CLAUDE_VERSION.test(version)) return undefined;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const manifest = yield* client.get(`${CLAUDE_RELEASES}/${version}/manifest.json`).pipe(
    Effect.flatMap((response) => response.text),
    Effect.flatMap(decodeClaudeManifest),
    Effect.timeout("10 seconds"),
    Effect.mapError((cause) => new ClaudeDriveError({ version, step: "release", cause })),
  );
  const tested = manifest.sdkCompat?.testedWrapperVersions ?? [];
  return manifest.version === version && tested.includes(sdkVersion)
    ? guestClaudeFromManifest(manifest)
    : undefined;
});

export const makeClaudeDrives = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/claude`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) {
  const { directory } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Per version: concurrent boots share one build.
  const locks = new Map<string, Semaphore.Semaphore>();
  const withVersionLock = <A, E, R>(version: string, effect: Effect.Effect<A, E, R>) => {
    let lock = locks.get(version);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(version, lock);
    }
    return Semaphore.withPermit(lock, effect);
  };
  const driveFile = (version: string) => path.join(directory, `${version}${DRIVE_SUFFIX}`);
  const versions = fs.readDirectory(directory).pipe(
    Effect.map((names) =>
      names.filter((name) => name.endsWith(DRIVE_SUFFIX)).map((name) => name.slice(0, -5)),
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  const find = (version: string) =>
    fs.exists(driveFile(version)).pipe(
      Effect.map((exists) => (exists ? driveFile(version) : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const build = Effect.fn("ClaudeDrives.build")(function* (claude: GuestClaude) {
    const fail = (step: ClaudeDriveError["step"]) => (cause: unknown) =>
      new ClaudeDriveError({ version: claude.version, step, cause });
    const mksquashfs = yield* findHostTool("mksquashfs", options.searchPath);
    if (mksquashfs === undefined) return yield* fail("squash")("mksquashfs is not on PATH");
    const staging = yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.makeTempDirectoryScoped({ directory, prefix: BUILD_PREFIX })),
        Effect.mapError(fail("store")),
      );
    // The drive's root directory becomes /opt/claude, which the guest's agent must read.
    const contents = path.join(staging, "claude");
    yield* fs
      .makeDirectory(contents)
      .pipe(Effect.andThen(fs.chmod(contents, 0o755)), Effect.mapError(fail("store")));
    yield* ensurePinnedFile(
      path.join(contents, "claude"),
      {
        url: `${CLAUDE_RELEASES}/${claude.version}/linux-x64/claude`,
        sha256: claude.sha256,
        mode: 0o755,
      },
      quiet,
    ).pipe(Effect.mapError(fail("download")));
    const drive = path.join(staging, `drive${DRIVE_SUFFIX}`);
    yield* runImageCommand(quiet, mksquashfs, [
      contents,
      drive,
      "-noappend",
      "-no-xattrs",
      "-no-progress",
      "-all-root",
    ]).pipe(Effect.mapError(fail("squash")));
    yield* fs
      .chmod(drive, 0o444)
      .pipe(
        Effect.andThen(fs.rename(drive, driveFile(claude.version))),
        Effect.mapError(fail("store")),
      );
    return driveFile(claude.version);
  }, Effect.scoped);

  return {
    /** The drive for `version`, when it was made before. */
    find,
    /** Every version with a drive. */
    versions,
    /** The drive for `claude`, downloading and squashing it first when it is new. */
    ensure: (claude: GuestClaude) =>
      withVersionLock(
        claude.version,
        find(claude.version).pipe(
          Effect.filterOrElse(
            (found) => found !== undefined,
            () => build(claude),
          ),
        ),
      ),
    /** Removes the drives of versions not in `keep`, and builds a stopped server left behind. */
    sweep: Effect.fn("ClaudeDrives.sweep")(function* (keep: ReadonlySet<string>) {
      const now = yield* Clock.currentTimeMillis;
      for (const version of yield* versions) {
        if (!keep.has(version)) yield* fs.remove(driveFile(version)).pipe(Effect.ignore);
      }
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      for (const name of names.filter((entry) => entry.startsWith(BUILD_PREFIX))) {
        const build = path.join(directory, name);
        yield* fs.stat(build).pipe(
          Effect.flatMap((info) => {
            const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? now;
            return now - modified > Duration.toMillis(ABANDONED_BUILD_AGE)
              ? fs.remove(build, { recursive: true })
              : Effect.void;
          }),
          Effect.ignore,
        );
      }
    }),
  };
});
