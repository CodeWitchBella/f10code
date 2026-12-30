#!/usr/bin/env node
// `vp run mobile:rtc-native [abi…]`: puts the library prebuilt.json pins into modules/f10-rtc/prebuilt/,
// from dl.f10code.app/deps/<sha256>/ or else this checkout's Nix build, only if it matches the pin.
// `--pin` re-pins to this checkout's nix/. Debug builds may skip the pin with
// F10_RTC_NATIVE_DEV=<a `nix build ./nix#f10-rtc-native-android` result>.
import * as NodeZlib from "node:zlib";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type RtcNativeFileName, vmHostFileUrl } from "@t3tools/host-files/manifest";
import { ensurePinnedFile, sha256Hex } from "@t3tools/host-files/pinned";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  hasNix,
  nixBuildFile,
  nixInputsHash,
  publishedManifest,
  repositoryRoot,
  VmHostFilesError,
} from "./lib/vm-host-files.ts";

const ABIS = ["arm64-v8a", "x86_64"] as const;
type Abi = (typeof ABIS)[number];

const Pinned = Schema.Struct({ sha256: Schema.String, size: Schema.Number });
const Pin = Schema.Struct({
  nixInputsHash: Schema.String,
  header: Schema.Struct({ sha256: Schema.String }),
  notices: Pinned,
  abis: Schema.Struct({
    "arm64-v8a": Schema.Struct({ archive: Pinned, library: Pinned }),
    x86_64: Schema.Struct({ archive: Pinned, library: Pinned }),
  }),
});
type Pin = typeof Pin.Type;
const PinJson = Schema.fromJsonString(Pin);
const decodePin = Schema.decodeEffect(PinJson);
const encodePin = Schema.encodeEffect(PinJson);

const archiveName = (abi: Abi): RtcNativeFileName => `f10-rtc-native-${abi}`;

const paths = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const module = path.join(root, "apps/mobile/modules/f10-rtc");
  return {
    module,
    pin: path.join(module, "prebuilt.json"),
    notices: path.join(module, "NOTICES.txt"),
    prebuilt: path.join(module, "prebuilt"),
    header: path.join(root, "nix/f10-rtc-native/native/include/f10_rtc.h"),
  };
});

const fail = (detail: string) => new VmHostFilesError({ detail });

const unpack = (archive: Uint8Array) =>
  Effect.try({
    try: () => new Uint8Array(NodeZlib.zstdDecompressSync(archive)),
    catch: (cause) => new VmHostFilesError({ detail: "An archive did not decompress", cause }),
  });

/** The archive for `abi`: downloaded by its pin, else built with Nix and checked against it. */
const fetchArchive = Effect.fn("mobileRtcNative.fetchArchive")(function* (
  abi: Abi,
  pin: Pin,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { sha256, size } = pin.abis[abi].archive;
  const output = (chunk: Uint8Array) => Effect.sync(() => process.stdout.write(chunk));
  const downloaded = yield* ensurePinnedFile(
    target,
    { url: vmHostFileUrl(archiveName(abi), sha256), sha256, size, mode: 0o644 },
    output,
  ).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Console.warn(`${error.message}: building ${archiveName(abi)} with Nix instead`).pipe(
        Effect.as(false),
      ),
    ),
  );
  if (downloaded) return;
  if (!(yield* hasNix)) {
    return yield* fail(`${archiveName(abi)} could not be downloaded and Nix isn't installed.`);
  }
  const bytes = yield* fs.readFile(yield* nixBuildFile(archiveName(abi)));
  const actual = yield* sha256Hex(bytes);
  if (actual !== sha256) {
    return yield* fail(
      `This checkout's Nix build of ${archiveName(abi)} has sha256 ${actual}, not the pinned ${sha256}: nix/ changed since prebuilt.json was pinned (re-pin with --pin).`,
    );
  }
  yield* fs.writeFile(target, bytes);
});

const install = Effect.fn("mobileRtcNative.install")(function* (abi: Abi, pin: Pin) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { prebuilt } = yield* paths;
  const directory = path.join(prebuilt, abi);
  const library = path.join(directory, "libf10_rtc_native.a");
  const expected = pin.abis[abi].library.sha256;
  if ((yield* fs.exists(library)) && (yield* sha256Hex(yield* fs.readFile(library))) === expected) {
    yield* Console.log(`${abi}: already the pinned library`);
    return;
  }
  yield* fs.makeDirectory(directory, { recursive: true });
  const archive = path.join(directory, "libf10_rtc_native.a.zst");
  yield* fetchArchive(abi, pin, archive);
  const bytes = yield* unpack(yield* fs.readFile(archive));
  const actual = yield* sha256Hex(bytes);
  if (actual !== expected) {
    return yield* fail(
      `${abi}: the archive unpacks to sha256 ${actual}, not the pinned ${expected}`,
    );
  }
  // Whole or not at all: a Gradle build may be reading the old file.
  yield* fs.writeFile(`${library}.partial`, bytes);
  yield* fs.rename(`${library}.partial`, library);
  yield* fs.remove(archive);
  yield* Console.log(`${abi}: installed the pinned library`);
});

/** Pins this checkout's Nix build, checked against what CI published for it if it did. */
const repin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* paths;
  const nixHash = yield* nixInputsHash;
  const published = yield* publishedManifest.pipe(
    Effect.catch((error) => Console.warn(error.message).pipe(Effect.as(undefined))),
  );
  const pinOf = Effect.fn("mobileRtcNative.pinOf")(function* (name: RtcNativeFileName) {
    const bytes = yield* fs.readFile(yield* nixBuildFile(name));
    const pinned = { sha256: yield* sha256Hex(bytes), size: bytes.length };
    const ci = published?.files[name];
    if (ci !== undefined && ci.sha256 !== pinned.sha256) {
      return yield* fail(
        `CI published ${name} with sha256 ${ci.sha256}, but this Nix build has ${pinned.sha256}: the build isn't reproducible.`,
      );
    }
    return { bytes, pinned };
  });
  const abi = Effect.fn("mobileRtcNative.pinAbi")(function* (abi: Abi) {
    const { bytes, pinned } = yield* pinOf(archiveName(abi));
    const library = yield* unpack(bytes);
    return {
      archive: pinned,
      library: { sha256: yield* sha256Hex(library), size: library.length },
    };
  });
  const notices = yield* pinOf("f10-rtc-native-notices");
  const pin: Pin = {
    nixInputsHash: nixHash,
    header: { sha256: yield* sha256Hex(yield* fs.readFile(files.header)) },
    notices: notices.pinned,
    abis: { "arm64-v8a": yield* abi("arm64-v8a"), x86_64: yield* abi("x86_64") },
  };
  yield* fs.writeFile(files.notices, notices.bytes);
  yield* fs.writeFileString(files.pin, `${yield* encodePin(pin)}\n`);
  yield* Console.log(
    `Pinned nix/ ${nixHash}${published === undefined ? " (not published yet)" : ""}; run vp fmt on prebuilt.json`,
  );
  return pin;
});

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* paths;
  const args = process.argv.slice(2);
  const requested = args.filter((arg) => arg !== "--pin");
  const unknown = requested.filter((arg) => !(ABIS as ReadonlyArray<string>).includes(arg));
  if (unknown.length > 0) {
    return yield* fail(
      `Unknown ABI ${unknown.join(", ")}: the library ships for ${ABIS.join(", ")}`,
    );
  }
  const pin = args.includes("--pin")
    ? yield* repin
    : yield* decodePin(yield* fs.readFileString(files.pin));
  if ((yield* sha256Hex(yield* fs.readFile(files.header))) !== pin.header.sha256) {
    return yield* fail(
      "nix/f10-rtc-native/native/include/f10_rtc.h changed since prebuilt.json was pinned: re-pin with --pin.",
    );
  }
  if ((yield* sha256Hex(yield* fs.readFile(files.notices))) !== pin.notices.sha256) {
    return yield* fail("NOTICES.txt doesn't match prebuilt.json: re-pin with --pin.");
  }
  for (const abi of requested.length > 0 ? (requested as ReadonlyArray<Abi>) : ABIS) {
    yield* install(abi, pin);
  }
});

main.pipe(
  Effect.provide([NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto]),
  NodeRuntime.runMain,
);
