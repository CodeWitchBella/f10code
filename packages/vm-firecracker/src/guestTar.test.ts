import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { replaceDirectoryFromTar } from "./guestTar.ts";

const encoder = new TextEncoder();

interface TestEntry {
  readonly name: string;
  readonly type?: "0" | "5" | "2" | "1" | "x" | "L";
  readonly data?: string;
  readonly linkname?: string;
}

function writeString(block: Uint8Array, offset: number, length: number, value: string) {
  block.set(encoder.encode(value).subarray(0, length), offset);
}

function header(entry: TestEntry, size: number): Uint8Array {
  const block = new Uint8Array(512);
  writeString(block, 0, 100, entry.name);
  writeString(block, 100, 8, "0000644\0");
  writeString(block, 108, 8, "0001750\0");
  writeString(block, 116, 8, "0001750\0");
  writeString(block, 124, 12, `${size.toString(8).padStart(11, "0")}\0`);
  writeString(block, 136, 12, "15303441000\0");
  writeString(block, 156, 1, entry.type ?? "0");
  writeString(block, 157, 100, entry.linkname ?? "");
  writeString(block, 257, 8, "ustar\u000000");
  block.fill(32, 148, 156);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  writeString(block, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

function tar(entries: ReadonlyArray<TestEntry>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const data = encoder.encode(entry.data ?? "");
    parts.push(header(entry, data.length), data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const archive = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    archive.set(part, offset);
    offset += part.length;
  }
  return archive;
}

const paxRecord = (key: string, value: string) => {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) length += 1;
  return `${length}${body}`;
};

// Splits the archive into odd-sized chunks, as a pipe would deliver it.
const chunked = (archive: Uint8Array) =>
  Stream.fromIterable(
    Array.from({ length: Math.ceil(archive.length / 700) }, (_, index) =>
      archive.subarray(index * 700, (index + 1) * 700),
    ),
  );

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guest-tar-" });
  const outside = path.join(root, "outside");
  const target = path.join(root, "mirror");
  yield* fs.makeDirectory(outside);
  yield* fs.makeDirectory(target);
  yield* fs.writeFileString(path.join(target, "previous.jsonl"), "old");
  return { fs, path, root, outside, target };
});

describe("replaceDirectoryFromTar", () => {
  it.effect("replaces the directory with the archive's files and folders", () =>
    Effect.gen(function* () {
      const { fs, path, target } = yield* setup;
      const longName = `projects/-workspace/${"a".repeat(150)}.jsonl`;
      const result = yield* replaceDirectoryFromTar({
        archive: chunked(
          tar([
            { name: "./", type: "5" },
            { name: "./projects/", type: "5" },
            { name: "./projects/-workspace/one.jsonl", data: '{"a":1}\n'.repeat(200) },
            { name: "./PaxHeaders/x", type: "x", data: paxRecord("path", longName) },
            { name: "ignored-short-name", data: "long" },
            { name: "././@LongLink", type: "L", data: "tasks/list/1.json\0" },
            { name: "tasks/list/1.j", data: "[]" },
            { name: "./empty/", type: "5" },
          ]),
        ),
        hostPath: target,
      });

      assert.deepEqual(result, Option.some({ files: 3, bytes: 1600 + 4 + 2 }));
      assert.equal(
        yield* fs.readFileString(path.join(target, "projects/-workspace/one.jsonl")),
        '{"a":1}\n'.repeat(200),
      );
      assert.equal(yield* fs.readFileString(path.join(target, longName)), "long");
      assert.equal(yield* fs.readFileString(path.join(target, "tasks/list/1.json")), "[]");
      assert.isTrue(yield* fs.exists(path.join(target, "empty")));
      assert.isFalse(yield* fs.exists(path.join(target, "previous.jsonl")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never creates a guest symlink, so later entries cannot write through one", () =>
    Effect.gen(function* () {
      const { fs, path, outside, target } = yield* setup;
      yield* replaceDirectoryFromTar({
        archive: chunked(
          tar([
            { name: "link", type: "2", linkname: outside },
            { name: "link/evil", data: "inside" },
            { name: "hard", type: "1", linkname: "/etc/passwd" },
          ]),
        ),
        hostPath: target,
      });

      assert.deepEqual(yield* fs.readDirectory(outside), []);
      const link = yield* fs.lstat(path.join(target, "link"));
      assert.equal(link.type, "Directory");
      assert.equal(yield* fs.readFileString(path.join(target, "link/evil")), "inside");
      assert.isFalse(yield* fs.exists(path.join(target, "hard")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { case: "parent segments", name: "../outside/escaped" },
    { case: "nested parent segments", name: "projects/../../outside/escaped" },
    { case: "an absolute path", name: "/tmp/escaped" },
    { case: "a pax path with parent segments", pax: "../outside/escaped" },
  ])("rejects $case and leaves the directory as it was", (testCase) =>
    Effect.gen(function* () {
      const { fs, path, outside, target } = yield* setup;
      const entries: TestEntry[] = [{ name: "fine.jsonl", data: "fine" }];
      if (testCase.pax !== undefined) {
        entries.push({ name: "PaxHeaders/x", type: "x", data: paxRecord("path", testCase.pax) });
      }
      entries.push({ name: testCase.name ?? "short", data: "escaped" });

      const error = yield* replaceDirectoryFromTar({
        archive: chunked(tar(entries)),
        hostPath: target,
      }).pipe(Effect.flip);

      assert.equal(error._tag, "GuestArchiveError");
      assert.equal(error.reason, "unsafe-path");
      assert.deepEqual(yield* fs.readDirectory(outside), []);
      assert.deepEqual(yield* fs.readDirectory(target), ["previous.jsonl"]);
      assert.isFalse(yield* fs.exists("/tmp/escaped"));
      const leftovers = (yield* fs.readDirectory(path.dirname(target))).toSorted();
      assert.deepEqual(leftovers, ["mirror", "outside"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the directory when the stream is empty", () =>
    Effect.gen(function* () {
      const { fs, path, target } = yield* setup;
      const result = yield* replaceDirectoryFromTar({ archive: Stream.empty, hostPath: target });

      assert.isTrue(Option.isNone(result));
      assert.deepEqual(yield* fs.readDirectory(target), ["previous.jsonl"]);
      const leftovers = (yield* fs.readDirectory(path.dirname(target))).toSorted();
      assert.deepEqual(leftovers, ["mirror", "outside"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops reading an archive larger than the limit", () =>
    Effect.gen(function* () {
      const { fs, target } = yield* setup;
      const error = yield* replaceDirectoryFromTar({
        archive: chunked(tar([{ name: "big", data: "x".repeat(4096) }])),
        hostPath: target,
        maxBytes: 1024,
      }).pipe(Effect.flip);

      assert.equal(error._tag, "GuestArchiveError");
      assert.equal(error.reason, "too-large");
      assert.deepEqual(yield* fs.readDirectory(target), ["previous.jsonl"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const file = tar([{ name: "a", data: "x".repeat(2000) }]);
  const corrupted = file.slice();
  corrupted[0] = 98;
  const withPaxSize = (size: string) =>
    tar([
      { name: "PaxHeaders/x", type: "x", data: paxRecord("size", size) },
      { name: "a", data: "x".repeat(2000) },
    ]);
  it.effect.each([
    { case: "a truncated archive", archive: file.subarray(0, 1024) },
    { case: "a corrupted header", archive: corrupted },
    { case: "a negative pax size", archive: withPaxSize("-5") },
    { case: "a pax size that is not a number", archive: withPaxSize("ten") },
    { case: "a pax size that is not an integer", archive: withPaxSize("1e3") },
  ])("rejects $case", ({ archive }) =>
    Effect.gen(function* () {
      const { fs, target } = yield* setup;
      const error = yield* replaceDirectoryFromTar({
        archive: chunked(archive),
        hostPath: target,
      }).pipe(Effect.flip);

      assert.equal(error._tag === "GuestArchiveError" && error.reason, "invalid-archive");
      assert.deepEqual(yield* fs.readDirectory(target), ["previous.jsonl"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
