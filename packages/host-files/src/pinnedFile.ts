import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

/** A file to download from `url`, which must have this sha256 and is installed with `mode`. */
export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly mode: number;
}

export class PinnedFileChecksumError extends Schema.TaggedError<PinnedFileChecksumError>()(
  "PinnedFileChecksumError",
  { url: Schema.String, expected: Schema.String, actual: Schema.String },
) {
  override get message(): string {
    return `Checksum mismatch for ${this.url}: expected sha256 ${this.expected}, got ${this.actual}.`;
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
    return "verified" as const;
  }
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(target),
    prefix: `.${path.basename(target)}-`,
  });
  const download = path.join(staging, "download");
  yield* output(new TextEncoder().encode(`Downloading ${pin.url}\n`));
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const response = yield* client.get(pin.url);
  yield* response.stream.pipe(
    Stream.tap((chunk) => onBytes(chunk.length)),
    Stream.run(fs.sink(download)),
  );
  yield* verify(download, pin.url, pin.sha256);
  yield* fs.chmod(download, pin.mode);
  yield* fs.rename(download, target);
  return "downloaded" as const;
}, Effect.scoped);
