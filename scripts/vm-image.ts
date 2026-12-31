#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildGuestImage,
  findGuestImageBuildTools,
  GUEST_IMAGE_FILES,
  guestImageInputs,
  guestImageSources,
  imageDirectoryFor,
  staleGuestImageFiles,
  pinnedHostFile,
  VM_ROOTFS_BASE_URL,
} from "@t3tools/vm-firecracker/image";
import { publishedVmHostFileName, VM_HOST_FILE_NAMES } from "@t3tools/host-files/manifest";
import { buildGuestAgent } from "@t3tools/vm-firecracker/agent";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { recordHostFiles } from "./lib/vm-host-files.ts";

class VmImageUnsupportedHostError extends Schema.TaggedError<VmImageUnsupportedHostError>()(
  "VmImageUnsupportedHostError",
  { platform: Schema.String, architecture: Schema.String },
) {
  override get message(): string {
    return `VM images are only built on x86_64 and arm64 Linux (this host is ${this.platform}/${this.architecture}).`;
  }
}

const TOOL_PACKAGES = {
  podman: "Podman (rootless)",
  "mkfs.ext4": "e2fsprogs",
  resize2fs: "e2fsprogs",
} as const;

class VmImageToolMissingError extends Schema.TaggedError<VmImageToolMissingError>()(
  "VmImageToolMissingError",
  { tool: Schema.Literals(["podman", "mkfs.ext4", "resize2fs"]) },
) {
  override get message(): string {
    return `\`${this.tool}\` was not found. Install ${TOOL_PACKAGES[this.tool]} to build the image.`;
  }
}

/** What a download takes from a manifest of scripts/f10-vm-rootfs.ts. */
const decodeRootfsManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      inputsHash: Schema.String,
      rootfs: Schema.Struct({ sha256: Schema.String, size: Schema.Number }),
      compressed: Schema.Struct({ size: Schema.Number }),
    }),
  ),
);

// Rebuilds only what changed; `--force` rebuilds every file.
const buildVmImage = Effect.fn("vmImage.build")(function* (input: {
  readonly baseDir: Option.Option<string>;
  readonly force: boolean;
  readonly rootfsManifest: Option.Option<string>;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  if (platform !== "linux" || (architecture !== "x64" && architecture !== "arm64")) {
    return yield* new VmImageUnsupportedHostError({ platform, architecture });
  }
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const baseDir = Option.match(input.baseDir, {
    onNone: () => env.T3CODE_HOME?.trim() || path.join(home, HOME_DIRECTORY_NAME),
    onSome: (baseDir) => path.resolve(baseDir),
  });
  const output = (chunk: Uint8Array) => Effect.sync(() => process.stdout.write(chunk));
  yield* buildGuestAgent(
    path.resolve(yield* path.fromFileUrl(new URL("..", import.meta.url))),
    output,
  );
  const fs = yield* FileSystem.FileSystem;
  // Unpublished host files are built here, then placed in the folder, where they check out.
  const built = yield* fs.makeTempDirectoryScoped({ prefix: "f10-vm-host-" });
  const host = yield* recordHostFiles(built);
  const sources = yield* guestImageSources;
  const inputs = yield* guestImageInputs(sources, host.files);
  // The folder for exactly these sources, which only servers with them and its pins boot.
  const directory = yield* imageDirectoryFor(baseDir, inputs);
  if (host.built) {
    yield* fs.makeDirectory(directory, { recursive: true });
    for (const name of VM_HOST_FILE_NAMES) {
      const target = path.join(directory, name);
      yield* fs.copyFile(path.join(built, publishedVmHostFileName(name, architecture)), target);
      yield* fs.chmod(target, pinnedHostFile(host.files, name).mode);
    }
  }
  yield* Console.log(`Building the VM image in ${directory}`);
  const files = input.force ? GUEST_IMAGE_FILES : yield* staleGuestImageFiles(directory, inputs);
  const manifest = Option.isNone(input.rootfsManifest)
    ? undefined
    : yield* decodeRootfsManifest(yield* fs.readFileString(input.rootfsManifest.value));
  const found =
    files.includes("rootfs.ext4") && manifest === undefined
      ? yield* findGuestImageBuildTools(env.PATH)
      : undefined;
  if (found !== undefined && "missing" in found) {
    return yield* new VmImageToolMissingError({ tool: found.missing });
  }
  const results = yield* buildGuestImage({
    directory,
    files,
    inputs,
    sources,
    hostFiles: host.files,
    rootfs:
      manifest === undefined
        ? found && {
            build: found.tools,
            // Set, it clamps the image's timestamps as CI's build does (scripts/f10-vm-rootfs.ts).
            sourceDateEpoch: env.SOURCE_DATE_EPOCH ? Number(env.SOURCE_DATE_EPOCH) : undefined,
          }
        : {
            download: {
              inputsHash: manifest.inputsHash,
              sha256: manifest.rootfs.sha256,
              size: manifest.rootfs.size,
              downloadSize: manifest.compressed.size,
            },
            baseUrl: VM_ROOTFS_BASE_URL,
          },
    output,
  });
  yield* Console.log(`VM image ready in ${directory}`);
  for (const name of GUEST_IMAGE_FILES) {
    yield* Console.log(`  ${name.padEnd(14)} ${results[name] ?? "up to date"}`);
  }
}, Effect.scoped);

const command = Command.make(
  "vm-image",
  {
    baseDir: Flag.String("base-dir").pipe(
      Flag.withDescription("The server's T3 home (default T3CODE_HOME, then ~/.f10)."),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Rebuild every file."),
      Flag.withDefault(false),
    ),
    rootfsManifest: Flag.String("rootfs-manifest").pipe(
      Flag.withDescription(
        "Download the root filesystem CI published for these sources instead of building it: its manifest, from `scripts/f10-manifest.sh fetch-rootfs`.",
      ),
      Flag.optional,
    ),
  },
  buildVmImage,
).pipe(
  Command.withDescription(
    "Build the VM thread guest image (rootfs.ext4) with rootless Podman and download the pinned Firecracker binary and guest kernel.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto]),
    NodeRuntime.runMain,
  );
}
