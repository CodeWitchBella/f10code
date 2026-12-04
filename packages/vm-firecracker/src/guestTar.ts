/**
 * Turns a tar stream produced inside the (untrusted) guest into a host directory.
 * Only regular files and directories are written, every name must stay inside the
 * target, and the archive is extracted into a fresh directory that then replaces
 * the target, so nothing the guest sends can follow a symlink or leave a partial copy.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class GuestArchiveError extends Schema.TaggedError<GuestArchiveError>()(
  "GuestArchiveError",
  {
    reason: Schema.Literals(["unsafe-path", "too-large", "invalid-archive"]),
  },
) {
  override get message(): string {
    return `The guest sent an archive that was rejected (${this.reason}).`;
  }
}

const isGuestArchiveError = Schema.is(GuestArchiveError);

const BLOCK = 512;
const MAX_NAME_LENGTH = 4096;
const MAX_HEADER_DATA = 1024 * 1024;
const MAX_ENTRIES = 100_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

type TarEntry =
  | { readonly kind: "directory"; readonly segments: ReadonlyArray<string> }
  | { readonly kind: "file"; readonly segments: ReadonlyArray<string>; readonly data: Uint8Array };

const decoder = new TextDecoder();

function cString(block: Uint8Array, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return decoder.decode(end < 0 ? field : field.subarray(0, end));
}

function octal(block: Uint8Array, offset: number, length: number): number {
  // GNU base-256 numbers only appear for sizes over 8 GiB, far past any limit here.
  if ((block[offset] ?? 0) & 0x80) throw new GuestArchiveError({ reason: "too-large" });
  const text = cString(block, offset, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/u.test(text)) throw new GuestArchiveError({ reason: "invalid-archive" });
  return Number.parseInt(text, 8);
}

function checksumMatches(block: Uint8Array): boolean {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) {
    sum += index >= 148 && index < 156 ? 32 : (block[index] ?? 0);
  }
  return sum === octal(block, 148, 8);
}

function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  const text = decoder.decode(data);
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (space < 0 || !Number.isSafeInteger(length) || length <= 0) {
      throw new GuestArchiveError({ reason: "invalid-archive" });
    }
    const record = text.slice(space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals < 0) throw new GuestArchiveError({ reason: "invalid-archive" });
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/** Segments inside the target, or `undefined` for the archive root itself. */
function safeSegments(name: string): ReadonlyArray<string> | undefined {
  if (name.length > MAX_NAME_LENGTH || name.includes("\0") || name.startsWith("/")) {
    throw new GuestArchiveError({ reason: "unsafe-path" });
  }
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) throw new GuestArchiveError({ reason: "unsafe-path" });
  return segments.length === 0 ? undefined : segments;
}

/** A push parser: feed it chunks as they arrive, then `finish`. */
class TarReader {
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private header: Uint8Array | undefined;
  private name: string | undefined;
  private paxName: string | undefined;
  private paxSize: number | undefined;
  private longName: string | undefined;
  private ended = false;
  private entries = 0;
  private totalBytes = 0;

  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Uint8Array): TarEntry[] {
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.length;
    const ready: TarEntry[] = [];
    while (!this.ended) {
      if (this.header === undefined) {
        const block = this.take(BLOCK);
        if (block === undefined) break;
        if (block.every((byte) => byte === 0)) {
          this.ended = true;
          break;
        }
        if (!checksumMatches(block)) throw new GuestArchiveError({ reason: "invalid-archive" });
        if (++this.entries > MAX_ENTRIES) throw new GuestArchiveError({ reason: "too-large" });
        this.header = block;
      }
      const header = this.header;
      const type = String.fromCharCode(header[156] ?? 0);
      const size =
        (type === "x" || type === "g" ? undefined : this.paxSize) ?? octal(header, 124, 12);
      const isMetadata = type === "x" || type === "g" || type === "L";
      if (isMetadata && size > MAX_HEADER_DATA)
        throw new GuestArchiveError({ reason: "too-large" });
      // Counted before buffering, for skipped entries too, so a huge entry is never held.
      if (this.totalBytes + size > this.maxBytes) {
        throw new GuestArchiveError({ reason: "too-large" });
      }
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (this.bufferedBytes < padded) break;
      const data = this.take(padded)?.subarray(0, size) ?? new Uint8Array();
      this.header = undefined;
      this.totalBytes += size;
      const isFile = type === "0" || type === "\0" || type === "7";

      if (type === "x") {
        const records = paxRecords(data);
        this.paxName = records.get("path") ?? this.paxName;
        const paxSize = records.get("size");
        this.paxSize = paxSize === undefined ? undefined : Number.parseInt(paxSize, 10);
        continue;
      }
      if (type === "g") continue;
      if (type === "L") {
        this.longName = cString(data, 0, data.length);
        continue;
      }

      const name = this.paxName ?? this.longName ?? this.ustarName(header);
      this.paxName = undefined;
      this.paxSize = undefined;
      this.longName = undefined;
      const segments = safeSegments(name);
      // Links, devices and FIFOs are dropped: the host never creates what the guest points at.
      if (segments === undefined || (!isFile && type !== "5")) continue;
      ready.push(type === "5" ? { kind: "directory", segments } : { kind: "file", segments, data });
    }
    return ready;
  }

  finish(): void {
    if (!this.ended) throw new GuestArchiveError({ reason: "invalid-archive" });
  }

  private ustarName(header: Uint8Array): string {
    const name = cString(header, 0, 100);
    const isUstar = cString(header, 257, 6) === "ustar";
    const prefix = isUstar ? cString(header, 345, 155) : "";
    return prefix === "" ? name : `${prefix}/${name}`;
  }

  private take(length: number): Uint8Array | undefined {
    if (this.bufferedBytes < length) return undefined;
    const joined = new Uint8Array(this.bufferedBytes);
    let offset = 0;
    for (const chunk of this.buffered) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    this.buffered = length < joined.length ? [joined.subarray(length)] : [];
    this.bufferedBytes = joined.length - length;
    return joined.subarray(0, length);
  }
}

/**
 * Replaces `hostPath` with the archive's regular files and directories. The previous
 * contents stay in place until the whole archive has been read and accepted.
 */
export const replaceDirectoryFromTar = Effect.fn("guestTar.replaceDirectory")(function* <E>(input: {
  readonly archive: Stream.Stream<Uint8Array, E>;
  readonly hostPath: string;
  readonly maxBytes?: number | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(input.hostPath);
  yield* fs.makeDirectory(parent, { recursive: true });
  const staging = yield* fs.makeTempDirectory({
    directory: parent,
    prefix: `${path.basename(input.hostPath)}.t3-pull-`,
  });
  const reader = new TarReader(input.maxBytes ?? DEFAULT_MAX_BYTES);
  let files = 0;
  let bytes = 0;

  const write = Effect.fnUntraced(function* (entry: TarEntry) {
    const target = path.join(staging, ...entry.segments);
    if (entry.kind === "directory") {
      yield* fs.makeDirectory(target, { recursive: true, mode: 0o755 });
      return;
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o755 });
    // `wx` never reuses a path: a duplicate entry fails instead of replacing anything.
    yield* fs.writeFile(target, entry.data, { flag: "wx", mode: 0o644 });
    files += 1;
    bytes += entry.data.length;
  });

  const extract = Effect.gen(function* () {
    yield* input.archive.pipe(
      Stream.runForEach((chunk) =>
        Effect.try({
          try: () => reader.push(chunk),
          catch: (cause) =>
            isGuestArchiveError(cause)
              ? cause
              : new GuestArchiveError({ reason: "invalid-archive" }),
        }).pipe(Effect.flatMap((entries) => Effect.forEach(entries, write, { discard: true }))),
      ),
    );
    yield* Effect.try({
      try: () => reader.finish(),
      catch: () => new GuestArchiveError({ reason: "invalid-archive" }),
    });
    const previous = `${staging}.old`;
    const hadPrevious = yield* fs.exists(input.hostPath);
    if (hadPrevious) yield* fs.rename(input.hostPath, previous);
    yield* fs.rename(staging, input.hostPath);
    if (hadPrevious) yield* fs.remove(previous, { recursive: true });
    return { files, bytes };
  });

  return yield* extract.pipe(
    Effect.onError(() => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});
