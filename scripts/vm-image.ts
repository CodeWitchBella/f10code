#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildGuestImage,
  decodeClaudeManifest,
  findGuestImageBuildTools,
  GUEST_IMAGE_FILES,
  guestClaudeFromManifest,
  guestImageInputs,
  guestImageSources,
  staleGuestImageFiles,
} from "@t3tools/vm-firecracker/image";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

class VmImageUnsupportedHostError extends Schema.TaggedError<VmImageUnsupportedHostError>()(
  "VmImageUnsupportedHostError",
  { platform: Schema.String, architecture: Schema.String },
) {
  override get message(): string {
    return `VM images are only built on x86_64 Linux (this host is ${this.platform}/${this.architecture}).`;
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

// Rebuilds only what changed; `--force` rebuilds every file.
const buildVmImage = Effect.fn("vmImage.build")(function* (input: {
  readonly out: Option.Option<string>;
  readonly force: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  if (platform !== "linux" || architecture !== "x64") {
    return yield* new VmImageUnsupportedHostError({ platform, architecture });
  }
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const directory = Option.match(input.out, {
    onNone: () => path.join(home, ".t3", "vm", "images"),
    onSome: (out) => path.resolve(out),
  });
  const sources = yield* guestImageSources;
  // The server's Agent SDK pins the guest's Claude CLI (apps/server/src/vm/guestClaude.ts).
  const manifest = yield* path.fromFileUrl(
    new URL(
      "../apps/server/node_modules/@anthropic-ai/claude-agent-sdk/manifest.json",
      import.meta.url,
    ),
  );
  const claude = guestClaudeFromManifest(
    yield* decodeClaudeManifest(yield* fs.readFileString(manifest)),
  );
  const inputs = yield* guestImageInputs({ sources, claude });
  const files = input.force ? GUEST_IMAGE_FILES : yield* staleGuestImageFiles(directory, inputs);
  const found = files.includes("rootfs.ext4")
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
    claude,
    tools: found?.tools,
    output: (chunk) => Effect.sync(() => process.stdout.write(chunk)),
  });
  yield* Console.log(`VM image ready in ${directory}`);
  for (const name of GUEST_IMAGE_FILES) {
    yield* Console.log(`  ${name.padEnd(12)} ${results[name] ?? "up to date"}`);
  }
});

const command = Command.make(
  "vm-image",
  {
    out: Flag.String("out").pipe(
      Flag.withDescription("Images directory (default ~/.t3/vm/images)."),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Rebuild every file."),
      Flag.withDefault(false),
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
