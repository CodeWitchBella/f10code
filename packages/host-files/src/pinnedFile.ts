import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

/** A file to download from `url`, which must have this sha256 and is installed with `mode`. */
export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly mode: number;
  /** When known, a download that grows past it is abandoned before it is hashed. */
  readonly size?: number;
}

/** A download that sends nothing this long is abandoned; a slow one that keeps sending is not. */
export const DOWNLOAD_STALL_TIMEOUT = Duration.seconds(30);

export class PinnedFileChecksumError extends Schema.TaggedError<PinnedFileChecksumError>()(
  "PinnedFileChecksumError",
  { url: Schema.String, expected: Schema.String, actual: Schema.String },
) {
  override get message(): string {
    return `Checksum mismatch for ${this.url}: expected sha256 ${this.expected}, got ${this.actual}.`;
  }
}

export class PinnedFileDownloadError extends Schema.TaggedError<PinnedFileDownloadError>()(
  "PinnedFileDownloadError",
  { url: Schema.String, detail: Schema.Literals(["stalled", "too_large"]) },
) {
  override get message(): string {
    return this.detail === "stalled"
      ? `${this.url} sent nothing for ${Duration.format(DOWNLOAD_STALL_TIMEOUT)}.`
      : `${this.url} is larger than its pin.`;
  }
}

/** Where progress lines go. */
export type PinnedFileOutput = (chunk: Uint8Array) => Effect.Effect<void>;

/** Told the size of each chunk a download receives. */
export type OnBytes = (bytes: number) => Effect.Effect<void>;
const ignoreBytes: OnBytes = () => Effect.void;

export const sha256Hex = Effect.fnUntraced(function* (data: string | Uint8Array) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(
    Digest.sha256,
    typeof data === "string" ? new TextEncoder().encode(data) : data,
  );
});

const verify = Effect.fnUntraced(function* (file: string, url: string, expected: string) {
  const fs = yield* FileSystem.FileSystem;
  const actual = yield* sha256Hex(yield* fs.readFile(file));
  if (actual !== expected) return yield* new PinnedFileChecksumError({ url, expected, actual });
});

/**
 * Installs `pin` at `target` unless the file there already matches it (one built before records
 * existed is then only recorded); never leaves an unverified file.
 */
export const ensurePinnedFile = Effect.fn("pinnedFile.ensure")(function* (
  target: string,
  pin: PinnedFile,
  output: PinnedFileOutput,
  onBytes: OnBytes = ignoreBytes,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* fs.exists(target)) && (yield* sha256Hex(yield* fs.readFile(target))) === pin.sha256) {
    // A symlink (say into a read-only /nix/store) keeps its target's mode. A file that verifies
    // stays usable when its mode can't be fixed; one that should run and can't fails at spawn.
    const info = yield* fs.lstat(target);
    if (info.type !== "SymbolicLink" && (info.mode & 0o777) !== pin.mode) {
      yield* fs
        .chmod(target, pin.mode)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not set a pinned file's mode", { target, error }),
          ),
        );
    }
    return "verified" as const;
  }
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(target),
    prefix: `.${path.basename(target)}-`,
  });
  const download = path.join(staging, "download");
  yield* output(new TextEncoder().encode(`Downloading ${pin.url}\n`));
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const stalled = new PinnedFileDownloadError({ url: pin.url, detail: "stalled" });
  const response = yield* client.get(pin.url).pipe(
    Effect.timeoutOrElse({
      duration: DOWNLOAD_STALL_TIMEOUT,
      orElse: () => Effect.fail(stalled),
    }),
  );
  let received = 0;
  yield* response.stream.pipe(
    Stream.timeoutOrElse({ duration: DOWNLOAD_STALL_TIMEOUT, orElse: () => Stream.fail(stalled) }),
    Stream.tap((chunk) => {
      received += chunk.length;
      return pin.size !== undefined && received > pin.size
        ? Effect.fail(new PinnedFileDownloadError({ url: pin.url, detail: "too_large" }))
        : onBytes(chunk.length);
    }),
    Stream.run(fs.sink(download)),
  );
  yield* verify(download, pin.url, pin.sha256);
  yield* fs.chmod(download, pin.mode);
  yield* fs.rename(download, target);
  return "downloaded" as const;
}, Effect.scoped);
