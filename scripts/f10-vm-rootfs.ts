#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Effect's Digest has no streaming hash, and the root filesystem is too big to hash in memory.
// Builds the VM root filesystem CI publishes at f10code.app/vm/rootfs/<inputsHash>/, where
// packaged servers download it: rootfs.ext4.zst and manifest.json, the record of how it was built.
// The build is `vp run vm:image`'s, with timestamps clamped to the image folder's last commit.
// CI runs this from .github/workflows/f10-vm-rootfs.yml. Runbook: docs/operations/06_f10-release.md.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildGuestImage,
  findGuestImageBuildTools,
  guestImageInputs,
  guestImageSources,
  rootfsInputsHash,
  runImageCommand,
} from "@t3tools/vm-firecracker/image";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

class VmRootfsError extends Schema.TaggedError<VmRootfsError>()("VmRootfsError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const IMAGE_FOLDER = "packages/vm-firecracker/image";

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const output = (chunk: Uint8Array) => Effect.sync(() => process.stdout.write(chunk));
const capture = (command: string, args: ReadonlyArray<string>) =>
  runImageCommand(output, command, args, true).pipe(Effect.map((text) => text.trim()));

const inputsHash = Effect.gen(function* () {
  const sources = yield* guestImageSources;
  const inputs = yield* guestImageInputs(sources);
  return { sources, inputs, hash: yield* rootfsInputsHash(inputs) };
});

/** The sha256 and size of `file`, read as a stream: the image is too big to hold in memory. */
const describeFile = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const hash = NodeCrypto.createHash("sha256");
      await NodeStreamPromises.pipeline(NodeFS.createReadStream(file), hash);
      return { sha256: hash.digest("hex"), size: (await NodeFS.promises.stat(file)).size };
    },
    catch: (cause) => new VmRootfsError({ detail: `Reading ${file} failed: ${cause}` }),
  });

const compress = (from: string, to: string) =>
  Effect.tryPromise({
    try: () =>
      NodeStreamPromises.pipeline(
        NodeFS.createReadStream(from),
        NodeZlib.createZstdCompress({
          params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 19 },
        }),
        NodeFS.createWriteStream(to),
      ),
    catch: (cause) => new VmRootfsError({ detail: `Compressing ${from} failed: ${cause}` }),
  });

const build = Effect.fn("vmRootfs.build")(function* (input: { readonly out: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const directory = path.resolve(input.out);
  const { sources, inputs, hash } = yield* inputsHash;

  // A shallow checkout has no such commit; CI fetches the history.
  const epochText = yield* capture("git", ["log", "-1", "--format=%ct", "--", IMAGE_FOLDER]);
  const sourceDateEpoch = Number(epochText);
  if (epochText === "" || !Number.isInteger(sourceDateEpoch)) {
    return yield* new VmRootfsError({ detail: `No commit touches ${IMAGE_FOLDER} in this clone.` });
  }
  const found = yield* findGuestImageBuildTools(env.PATH);
  if ("missing" in found) {
    return yield* new VmRootfsError({ detail: `${found.missing} was not found.` });
  }

  let packages: ReadonlyArray<string> = [];
  yield* buildGuestImage({
    directory,
    files: ["rootfs.ext4"],
    inputs,
    sources,
    rootfs: {
      build: found.tools,
      sourceDateEpoch,
      inspect: (image) =>
        image
          .runBeside("chroot", [
            image.mountPoint,
            "dpkg-query",
            "-W",
            "--showformat=${binary:Package}=${Version}\\n",
          ])
          .pipe(
            Effect.map((list) => {
              packages = list.split("\n").filter(Boolean).toSorted();
            }),
          ),
    },
    output,
  });
  if (packages.length === 0) {
    return yield* new VmRootfsError({ detail: "dpkg-query listed no packages." });
  }

  const containerfile = sources.find((source) => source.name === "Containerfile")?.content ?? "";
  const reference = /^FROM\s+(\S+)/m.exec(containerfile)?.[1];
  if (reference === undefined) {
    return yield* new VmRootfsError({ detail: "The Containerfile names no base image." });
  }
  const podman = found.tools.podman;
  const baseDigest = yield* capture(podman, [
    "image",
    "inspect",
    "--format",
    "{{.Digest}}",
    reference,
  ]);
  const podmanVersion = (yield* capture(podman, ["--version"])).replace(/^podman version /, "");
  // mke2fs prints its version to stderr.
  const mke2fsVersion = yield* capture("sh", ["-c", `"$0" -V 2>&1`, found.tools.mkfsExt4]);
  const e2fsprogs = /^mke2fs (\S+)/.exec(mke2fsVersion)?.[1] ?? mke2fsVersion;

  const rootfs = path.join(directory, "rootfs.ext4");
  const compressed = path.join(directory, "rootfs.ext4.zst");
  yield* Console.log("Compressing rootfs.ext4");
  yield* compress(rootfs, compressed);
  const runUrl =
    env.GITHUB_RUN_ID && env.GITHUB_REPOSITORY
      ? `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;
  const manifest = {
    inputsHash: hash,
    inputs: inputs["rootfs.ext4"],
    rootfs: { file: "rootfs.ext4", ...(yield* describeFile(rootfs)) },
    compressed: { file: "rootfs.ext4.zst", ...(yield* describeFile(compressed)) },
    sourceDateEpoch,
    baseImage: { reference, digest: baseDigest },
    packages,
    tools: { podman: podmanVersion, e2fsprogs },
    commit: yield* capture("git", ["rev-parse", "HEAD"]),
    ...(runUrl === undefined ? {} : { runUrl }),
  };
  yield* fs.writeFileString(
    path.join(directory, "manifest.json"),
    `${yield* encodeManifest(manifest)}\n`,
  );
  yield* Console.log(`Built ${hash}: ${compressed} and manifest.json`);
});

const command = Command.make("f10-vm-rootfs").pipe(
  Command.withDescription("Build the VM root filesystem F10 Code publishes for packaged servers."),
  Command.withSubcommands([
    Command.make("hash", {}, () =>
      inputsHash.pipe(Effect.flatMap(({ hash }) => Console.log(hash))),
    ).pipe(
      Command.withDescription("Print the inputs hash, the folder under f10code.app/vm/rootfs/."),
    ),
    Command.make(
      "build",
      {
        out: Flag.String("out").pipe(
          Flag.withDescription("Where to write rootfs.ext4, rootfs.ext4.zst and manifest.json."),
        ),
      },
      build,
    ).pipe(
      Command.withDescription(
        "Build rootfs.ext4 with timestamps clamped to the image folder's last commit, compress it and write its manifest.",
      ),
    ),
  ]),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  NodeRuntime.runMain,
);
