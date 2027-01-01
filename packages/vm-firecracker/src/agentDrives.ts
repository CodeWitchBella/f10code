/**
 * Agent drives: one read-only squashfs per version of an agent's program, which a guest mounts at
 * /opt/claude. A VM opens its drive at boot, so removing a version never affects a VM that runs it.
 */
import type { PinnedFile } from "@t3tools/host-files/pinned";
import { ensurePinnedFile } from "@t3tools/host-files/pinned";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { findHostTool } from "./availability.ts";
import { runImageCommand } from "./guestImage.ts";

// Drives made before releases' signatures were checked are `<version>.sqfs`; sweeps remove them.
const DRIVE_SUFFIX = ".verified.sqfs";
const LEGACY_DRIVE_SUFFIX = ".sqfs";
const BUILD_PREFIX = ".build-";
// A build directory this old was left by a server that stopped mid-build.
const ABANDONED_BUILD_AGE = Duration.hours(1);
const quiet = () => Effect.void;

/** One version of an agent's program. */
export interface GuestAgentProgram {
  readonly version: string;
  /** The one file its drive is made from. */
  readonly pin: PinnedFile;
}

export class AgentDriveError extends Schema.TaggedError<AgentDriveError>()("AgentDriveError", {
  program: Schema.String,
  version: Schema.String,
  step: Schema.Literals([
    "release",
    "signature",
    "download",
    "checksum",
    "unpack",
    "squash",
    "store",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Getting ${this.program} ${this.version} for VMs failed at ${this.step}.`;
  }
}

export const makeAgentDrives = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/<agent>`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
  /** For errors. */
  readonly program: string;
  /** What the pinned file becomes in the drive's root. */
  readonly contents:
    | { readonly file: string }
    | {
        /** Paths of the `.tar.gz` to leave out. */
        readonly archiveWithout: ReadonlyArray<string>;
      };
  /** Texts of T3 Code's own to put beside it, by file name. A version stands for one set of them. */
  readonly files?: Readonly<Record<string, string>>;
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
  const names = fs
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const versions = names.pipe(
    Effect.map((all) =>
      all
        .filter((name) => name.endsWith(DRIVE_SUFFIX))
        .map((name) => name.slice(0, -DRIVE_SUFFIX.length)),
    ),
  );

  const find = (version: string) =>
    fs.exists(driveFile(version)).pipe(
      Effect.map((exists) => (exists ? driveFile(version) : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const build = Effect.fn("AgentDrives.build")(function* (agent: GuestAgentProgram) {
    const fail = (step: AgentDriveError["step"]) => (cause: unknown) =>
      new AgentDriveError({ program: options.program, version: agent.version, step, cause });
    const mksquashfs = yield* findHostTool("mksquashfs", options.searchPath);
    if (mksquashfs === undefined) return yield* fail("squash")("mksquashfs is not on PATH");
    const staging = yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.makeTempDirectoryScoped({ directory, prefix: BUILD_PREFIX })),
        Effect.mapError(fail("store")),
      );
    // The drive's root directory becomes /opt/claude, which the guest's agent must read.
    const contents = path.join(staging, "contents");
    yield* fs
      .makeDirectory(contents)
      .pipe(Effect.andThen(fs.chmod(contents, 0o755)), Effect.mapError(fail("store")));
    const pinned =
      "file" in options.contents
        ? path.join(contents, options.contents.file)
        : path.join(staging, "archive.tar.gz");
    yield* ensurePinnedFile(pinned, agent.pin, quiet).pipe(
      Effect.mapError((cause) =>
        fail(cause._tag === "PinnedFileChecksumError" ? "checksum" : "download")(cause),
      ),
    );
    if ("archiveWithout" in options.contents) {
      const tar = yield* findHostTool("tar", options.searchPath);
      if (tar === undefined) return yield* fail("unpack")("tar is not on PATH");
      yield* runImageCommand(quiet, tar, [
        "-xpzf",
        pinned,
        "-C",
        contents,
        "--no-same-owner",
        ...options.contents.archiveWithout.map((name) => `--exclude=${name}`),
      ]).pipe(Effect.mapError(fail("unpack")));
    }
    for (const [name, text] of Object.entries(options.files ?? {})) {
      const file = path.join(contents, name);
      yield* fs
        .writeFileString(file, text)
        .pipe(Effect.andThen(fs.chmod(file, 0o644)), Effect.mapError(fail("store")));
    }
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
        Effect.andThen(fs.rename(drive, driveFile(agent.version))),
        Effect.mapError(fail("store")),
      );
    return driveFile(agent.version);
  }, Effect.scoped);

  return {
    /** The drive for `version`, when it was made before. */
    find: (version: string) => withVersionLock(version, find(version)),
    /** Whether there is one now. Unlike `find`, it doesn't wait for a download. */
    isMade: (version: string) => Effect.map(find(version), (file) => file !== undefined),
    /** Every version with a drive. */
    versions,
    /** Whether this home ever had a drive, counting those sweeps will remove. */
    used: names.pipe(Effect.map((all) => all.some((name) => name.endsWith(LEGACY_DRIVE_SUFFIX)))),
    /** The drive for `agent`, downloading and squashing it first when it is new. */
    ensure: (agent: GuestAgentProgram) =>
      withVersionLock(
        agent.version,
        find(agent.version).pipe(
          Effect.filterOrElse(
            (found) => found !== undefined,
            () => build(agent),
          ),
        ),
      ),
    /**
     * Removes the drives of versions not in `keep` and those made before signatures were
     * checked, and builds a stopped server left behind. `keep` is asked just before each removal,
     * with `find` and `ensure` waiting, so a version it learns of meanwhile stays or is made anew.
     */
    sweep: Effect.fn("AgentDrives.sweep")(function* (keep: Pick<ReadonlySet<string>, "has">) {
      const now = yield* Clock.currentTimeMillis;
      for (const name of yield* names) {
        const file = path.join(directory, name);
        if (name.endsWith(DRIVE_SUFFIX)) {
          const version = name.slice(0, -DRIVE_SUFFIX.length);
          yield* withVersionLock(
            version,
            Effect.suspend(() => (keep.has(version) ? Effect.void : fs.remove(file))),
          ).pipe(Effect.ignore);
        } else if (name.endsWith(LEGACY_DRIVE_SUFFIX)) {
          yield* fs.remove(file).pipe(Effect.ignore);
        } else if (name.startsWith(BUILD_PREFIX)) {
          yield* fs.stat(file).pipe(
            Effect.flatMap((info) => {
              const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? now;
              return now - modified > Duration.toMillis(ABANDONED_BUILD_AGE)
                ? fs.remove(file, { recursive: true })
                : Effect.void;
            }),
            Effect.ignore,
          );
        }
      }
    }),
  };
});
