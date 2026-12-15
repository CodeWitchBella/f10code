#!/usr/bin/env node
// `vp run rtc:peer`: puts this checkout's f10-rtc-peer sidecar, and the test peer
// RtcPeers.test.ts plays the browser with, where a dev server and the test find them
// (DEV_RTC_PEER_DIRECTORY, gitignored). The sidecar is the one CI published for nix/, checked
// against its manifest's sha256, else a Nix build; the test peer is never published.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEV_RTC_PEER,
  DEV_RTC_PEER_DIRECTORY,
  DEV_RTC_TEST_PEER,
  vmHostFileUrl,
} from "@t3tools/host-files/manifest";
import { ensurePinnedFile } from "@t3tools/host-files/pinned";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { FetchHttpClient } from "effect/http";

import {
  hasNix,
  nixBuildFile,
  nixInputsHash,
  publishedManifest,
  VmHostFilesError,
} from "./lib/vm-host-files.ts";

/** Copies a Nix build to `target` whole: a server may be starting the old file meanwhile. */
const install = Effect.fn("rtcPeer.install")(function* (built: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const staging = `${target}.partial`;
  yield* fs.copyFile(built, staging);
  yield* fs.chmod(staging, 0o755);
  yield* fs.rename(staging, target);
});

const rtcPeer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const name =
    platform !== "linux"
      ? undefined
      : architecture === "x64"
        ? "f10-rtc-peer"
        : architecture === "arm64"
          ? "f10-rtc-peer-arm64"
          : undefined;
  if (name === undefined) {
    return yield* new VmHostFilesError({
      detail: `The RTC sidecar runs on x64 and arm64 Linux only (this host is ${platform}/${architecture}).`,
    });
  }
  const sidecar = yield* path.fromFileUrl(DEV_RTC_PEER);
  const testPeer = yield* path.fromFileUrl(DEV_RTC_TEST_PEER);
  yield* fs.makeDirectory(yield* path.fromFileUrl(DEV_RTC_PEER_DIRECTORY), { recursive: true });
  const nix = yield* hasNix;

  const nixHash = yield* nixInputsHash;
  const published = yield* publishedManifest(nixHash).pipe(
    Effect.catch((error) =>
      Console.warn(`${error.message}: building with Nix instead`).pipe(Effect.as(undefined)),
    ),
  );
  if (published !== undefined) {
    const { sha256 } = published.files[name];
    const url = vmHostFileUrl(name, sha256);
    const output = (chunk: Uint8Array) => Effect.sync(() => process.stdout.write(chunk));
    const result = yield* ensurePinnedFile(sidecar, { url, sha256, mode: 0o755 }, output);
    yield* Console.log(`Sidecar ${result === "verified" ? "is already" : "is"} nix/ ${nixHash}'s`);
  } else if (nix) {
    yield* Console.log(`No sidecar is published for nix/ ${nixHash}: building it with Nix`);
    yield* install(yield* nixBuildFile(name), sidecar);
  } else {
    return yield* new VmHostFilesError({
      detail: `No sidecar is published for nix/ ${nixHash} and Nix isn't installed to build it.`,
    });
  }
  yield* Console.log(`  ${sidecar}`);

  if (nix) {
    yield* install(yield* nixBuildFile("f10-rtc-peer-testpeer"), testPeer);
    yield* Console.log(`Test peer (for RtcPeers.test.ts)\n  ${testPeer}`);
  } else {
    yield* Console.warn(
      "Nix isn't installed: RtcPeers.test.ts also needs the test peer, which only Nix builds.",
    );
  }
});

rtcPeer.pipe(
  Effect.provide([NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto]),
  NodeRuntime.runMain,
);
