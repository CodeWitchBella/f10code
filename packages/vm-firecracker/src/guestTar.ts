/**
 * Turns a tar stream produced inside the (untrusted) guest into a host directory.
 * Only regular files and directories are written, every name must stay inside the
 * target, and the archive is extracted into a fresh directory that then replaces
 * the target, so nothing the guest sends can follow a symlink or leave a partial copy.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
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

/** A file's data follows its `file` event as `data` events, in order, before the next entry. */
type TarEvent =
  | { readonly kind: "directory"; readonly segments: ReadonlyArray<string> }
  | { readonly kind: "file"; readonly segments: ReadonlyArray<string> }
  | { readonly kind: "data"; readonly data: Uint8Array };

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

/** Chunks as they arrive; reads copy only what a header needs, file data is passed through. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  private offset = 0;
  size = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  /** Up to `max` bytes from the front of one chunk, without copying. Needs `size > 0`. */
  takeSome(max: number): Uint8Array {
    const first = this.chunks[0]!;
    const piece = first.subarray(this.offset, this.offset + max);
    this.offset += piece.length;
    this.size -= piece.length;
    if (this.offset === first.length) {
      this.chunks.shift();
      this.offset = 0;
    }
    return piece;
  }

  /** Exactly `length` bytes, or `undefined` until that many have arrived. */
  take(length: number): Uint8Array | undefined {
    if (this.size < length) return undefined;
    const joined = new Uint8Array(length);
    for (let filled = 0; filled < length;) {
      const piece = this.takeSome(length - filled);
      joined.set(piece, filled);
      filled += piece.length;
    }
    return joined;
  }
}

type Body =
  | { readonly kind: "metadata"; readonly type: string; readonly size: number }
  | { readonly kind: "file" | "skip"; remaining: number; padding: number };

/** A push parser: feed it chunks as they arrive, then `finish`. Holds at most one header's data. */
class TarReader {
  private readonly queue = new ByteQueue();
  private body: Body | undefined;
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

  push(chunk: Uint8Array): TarEvent[] {
    this.queue.push(chunk);
    const events: TarEvent[] = [];
    while (!this.ended) {
      const body = this.body;
      if (body === undefined) {
        const block = this.queue.take(BLOCK);
        if (block === undefined) break;
        if (block.every((byte) => byte === 0)) {
          this.ended = true;
          break;
        }
        if (!checksumMatches(block)) throw new GuestArchiveError({ reason: "invalid-archive" });
        if (++this.entries > MAX_ENTRIES) throw new GuestArchiveError({ reason: "too-large" });
        this.body = this.startEntry(block, events);
        continue;
      }
      if (body.kind === "metadata") {
        const data = this.queue.take(paddedSize(body.size));
        if (data === undefined) break;
        this.readMetadata(body.type, data.subarray(0, body.size));
        this.body = undefined;
        continue;
      }
      if (body.remaining === 0 && body.padding === 0) {
        this.body = undefined;
        continue;
      }
      if (this.queue.size === 0) break;
      if (body.remaining > 0) {
        const data = this.queue.takeSome(body.remaining);
        body.remaining -= data.length;
        if (body.kind === "file") events.push({ kind: "data", data });
      } else {
        body.padding -= this.queue.takeSome(body.padding).length;
      }
    }
    return events;
  }

  finish(): void {
    if (!this.ended) throw new GuestArchiveError({ reason: "invalid-archive" });
  }

  private startEntry(header: Uint8Array, events: TarEvent[]): Body {
    const type = String.fromCharCode(header[156] ?? 0);
    const isMetadata = type === "x" || type === "g" || type === "L";
    const size = (isMetadata ? undefined : this.paxSize) ?? octal(header, 124, 12);
    if (isMetadata && size > MAX_HEADER_DATA) throw new GuestArchiveError({ reason: "too-large" });
    // Counted before any data is read, for skipped entries too.
    if (this.totalBytes + size > this.maxBytes) {
      throw new GuestArchiveError({ reason: "too-large" });
    }
    this.totalBytes += size;
    if (isMetadata) return { kind: "metadata", type, size };

    const name = this.paxName ?? this.longName ?? this.ustarName(header);
    this.paxName = undefined;
    this.paxSize = undefined;
    this.longName = undefined;
    const segments = safeSegments(name);
    const padding = paddedSize(size) - size;
    const isFile = type === "0" || type === "\0" || type === "7";
    // Links, devices and FIFOs are dropped: the host never creates what the guest points at.
    if (segments === undefined || (!isFile && type !== "5")) {
      return { kind: "skip", remaining: size, padding };
    }
    if (type === "5") {
      events.push({ kind: "directory", segments });
      return { kind: "skip", remaining: size, padding };
    }
    events.push({ kind: "file", segments });
    return { kind: "file", remaining: size, padding };
  }

  private readMetadata(type: string, data: Uint8Array): void {
    if (type === "L") {
      this.longName = cString(data, 0, data.length);
      return;
    }
    if (type !== "x") return;
    const records = paxRecords(data);
    this.paxName = records.get("path") ?? this.paxName;
    const paxSize = records.get("size");
    if (paxSize === undefined) {
      this.paxSize = undefined;
      return;
    }
    const size = /^[0-9]+$/u.test(paxSize) ? Number(paxSize) : Number.NaN;
    if (!Number.isSafeInteger(size)) throw new GuestArchiveError({ reason: "invalid-archive" });
    this.paxSize = size;
  }

  private ustarName(header: Uint8Array): string {
    const name = cString(header, 0, 100);
    const isUstar = cString(header, 257, 6) === "ustar";
    const prefix = isUstar ? cString(header, 345, 155) : "";
    return prefix === "" ? name : `${prefix}/${name}`;
  }
}

const paddedSize = (size: number) => Math.ceil(size / BLOCK) * BLOCK;

/**
 * Replaces `hostPath` with the archive's regular files and directories. The previous
 * contents stay in place until the whole archive has been read and accepted. A stream with
 * no bytes at all is no archive: it replaces nothing and yields `None`.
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
  let file: string | undefined;

  // Once per tar event, inside the pull's span.
  const write = Effect.fnUntraced(function* (event: TarEvent) {
    if (event.kind === "data") {
      if (file === undefined) return;
      yield* fs.writeFile(file, event.data, { flag: "a" });
      bytes += event.data.length;
      return;
    }
    const target = path.join(staging, ...event.segments);
    if (event.kind === "directory") {
      file = undefined;
      yield* fs.makeDirectory(target, { recursive: true, mode: 0o755 });
      return;
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o755 });
    // `wx` never reuses a path: a duplicate entry fails instead of replacing anything.
    yield* fs.writeFile(target, new Uint8Array(), { flag: "wx", mode: 0o644 });
    file = target;
    files += 1;
  });

  let received = false;
  const extract = Effect.gen(function* () {
    yield* input.archive.pipe(
      Stream.runForEach((chunk) =>
        Effect.try({
          try: () => {
            received ||= chunk.length > 0;
            return reader.push(chunk);
          },
          catch: (cause) =>
            isGuestArchiveError(cause)
              ? cause
              : new GuestArchiveError({ reason: "invalid-archive" }),
        }).pipe(Effect.flatMap((events) => Effect.forEach(events, write, { discard: true }))),
      ),
    );
    if (!received) {
      yield* fs.remove(staging, { recursive: true });
      return Option.none();
    }
    yield* Effect.try({
      try: () => reader.finish(),
      catch: () => new GuestArchiveError({ reason: "invalid-archive" }),
    });
    const previous = `${staging}.old`;
    const hadPrevious = yield* fs.exists(input.hostPath);
    if (hadPrevious) yield* fs.rename(input.hostPath, previous);
    yield* fs.rename(staging, input.hostPath);
    if (hadPrevious) yield* fs.remove(previous, { recursive: true });
    return Option.some({ files, bytes });
  });

  return yield* extract.pipe(
    Effect.onError(() => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});
