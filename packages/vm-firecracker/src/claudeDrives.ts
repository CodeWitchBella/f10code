/**
 * Claude drives: one read-only squashfs per Claude CLI version in `<T3 home>/vm/claude`, holding
 * the guest's `claude` (mounted at /opt/claude). A VM opens its drive at boot, so removing a
 * version never affects a VM that runs it.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import { ensurePinnedFile } from "@t3tools/host-files/pinned";

import { findHostTool } from "./availability.ts";
import { verifyClaudeManifest } from "./claudeSignature.ts";
import { GUEST_CLAUDE_PLATFORM } from "./guestArchitecture.ts";
import { runImageCommand } from "./guestImage.ts";

export { GUEST_CLAUDE_PLATFORM };
export const CLAUDE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
/** What a version must look like: it becomes part of a URL and a file name. */
export const CLAUDE_VERSION = /^\d+\.\d+\.\d+$/u;
// Drives made before releases' signatures were checked are `<version>.sqfs`; sweeps remove them.
const DRIVE_SUFFIX = ".verified.sqfs";
const LEGACY_DRIVE_SUFFIX = ".sqfs";
/**
 * Anthropic signs release manifests from 2.1.89 on; earlier ones have none
 * (https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing).
 */
const FIRST_SIGNED_RELEASE = [2, 1, 89] as const;
const BUILD_PREFIX = ".build-";
// A build directory this old was left by a server that stopped mid-build.
const ABANDONED_BUILD_AGE = Duration.hours(1);
const quiet = () => Effect.void;

/** A Claude CLI build for the guest: its version and its platform's binary's sha256. */
export interface GuestClaude {
  readonly version: string;
  readonly sha256: string;
}

const ClaudeManifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Struct({
    "linux-x64": Schema.Struct({ checksum: Schema.String }),
    "linux-arm64": Schema.Struct({ checksum: Schema.String }),
  }),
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
  sha256: manifest.platforms[GUEST_CLAUDE_PLATFORM].checksum,
});

export class ClaudeDriveError extends Schema.TaggedError<ClaudeDriveError>()("ClaudeDriveError", {
  version: Schema.String,
  step: Schema.Literals(["release", "signature", "download", "checksum", "squash", "store"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Getting Claude Code ${this.version} for VMs failed at ${this.step}.`;
  }
}

const isSignedRelease = (version: string) => {
  const parts = version.split(".").map(Number);
  for (const [index, first] of FIRST_SIGNED_RELEASE.entries()) {
    const part = parts[index] ?? 0;
    if (part !== first) return part > first;
  }
  return true;
};

/**
 * Whether a `manifest.json.sig` is Anthropic's signature over exactly these manifest bytes; tests
 * swap in their own signer.
 */
export const ClaudeReleaseVerifier = Context.Reference<
  (manifest: Uint8Array, signature: string) => boolean
>("t3/vm/ClaudeReleaseVerifier", { defaultValue: () => verifyClaudeManifest });

/**
 * `version`'s build for the guest, or undefined when its release doesn't list `sdkVersion` among the
 * Agent SDK versions it was tested with or predates signed releases. Fails at `signature` when
 * the release's manifest isn't signed by Anthropic, before anything in it is read.
 */
export const claudeRelease = Effect.fn("claudeDrives.release")(function* (
  version: string,
  sdkVersion: string,
) {
  if (!CLAUDE_VERSION.test(version)) return undefined;
  if (!isSignedRelease(version)) return undefined;
  const client = yield* HttpClient.HttpClient;
  const verify = yield* ClaudeReleaseVerifier;
  const fail = (step: ClaudeDriveError["step"]) => (cause: unknown) =>
    new ClaudeDriveError({ version, step, cause });
  const fetch = (file: string) =>
    client.get(`${CLAUDE_RELEASES}/${version}/${file}`).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.arrayBuffer, (body) => ({
          status: response.status,
          body: new Uint8Array(body),
        })),
      ),
      Effect.timeout("10 seconds"),
      Effect.mapError(fail("release")),
    );
  const manifestFile = yield* fetch("manifest.json");
  if (manifestFile.status !== 200) {
    return yield* fail("release")(`manifest.json answered ${manifestFile.status}`);
  }
  const signature = yield* fetch("manifest.json.sig");
  if (signature.status !== 200) {
    // Only a missing signature is the release's fault; other answers may pass.
    const missing = signature.status === 403 || signature.status === 404;
    return yield* fail(missing ? "signature" : "release")(
      `manifest.json.sig answered ${signature.status}`,
    );
  }
  if (!verify(manifestFile.body, new TextDecoder().decode(signature.body))) {
    return yield* fail("signature")("manifest.json.sig doesn't verify");
  }
  const manifest = yield* decodeClaudeManifest(new TextDecoder().decode(manifestFile.body)).pipe(
    Effect.mapError(fail("release")),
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
        url: `${CLAUDE_RELEASES}/${claude.version}/${GUEST_CLAUDE_PLATFORM}/claude`,
        sha256: claude.sha256,
        mode: 0o755,
      },
      quiet,
    ).pipe(
      Effect.mapError((cause) =>
        fail(cause._tag === "PinnedFileChecksumError" ? "checksum" : "download")(cause),
      ),
    );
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
    find: (version: string) => withVersionLock(version, find(version)),
    /** Every version with a drive. */
    versions,
    /** Whether this home ever had a drive, counting those sweeps will remove. */
    used: names.pipe(Effect.map((all) => all.some((name) => name.endsWith(LEGACY_DRIVE_SUFFIX)))),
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
    /**
     * Removes the drives of versions not in `keep` and those made before signatures were
     * checked, and builds a stopped server left behind. `keep` is asked just before each removal,
     * with `find` and `ensure` waiting, so a version it learns of meanwhile stays or is made anew.
     */
    sweep: Effect.fn("ClaudeDrives.sweep")(function* (keep: Pick<ReadonlySet<string>, "has">) {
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
