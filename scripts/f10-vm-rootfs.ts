#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest has no streaming hash, and the root filesystem is too big to hash in memory.
// Builds the VM root filesystem CI publishes at dl.f10code.app/vm/rootfs/<inputsHash>/, where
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
  GUEST_ARCHITECTURE,
  type GuestArchitecture,
  guestImageSources,
  rootfsInputs,
  rootfsInputsHash,
  runImageCommand,
} from "@t3tools/vm-firecracker/image";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

class VmRootfsError extends Schema.TaggedError<VmRootfsError>()("VmRootfsError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const IMAGE_FOLDER = "packages/vm-firecracker/image";

// Podman mounts a systemd service's notify socket into each RUN step, leaving its folders in
// the image.
delete process.env.NOTIFY_SOCKET;

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

/** What a rebuild takes from a published manifest. */
const ReproduceManifest = Schema.Struct({
  inputsHash: Schema.String,
  sourceDateEpoch: Schema.Number,
  baseImage: Schema.Struct({ reference: Schema.String, digest: Schema.String }),
  rootfs: Schema.Struct({ sha256: Schema.String }),
  commit: Schema.String,
});
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ReproduceManifest));

const readManifest = Effect.fn("vmRootfs.readManifest")(
  function* (from: string) {
    if (!/^https?:\/\//.test(from)) {
      return yield* decodeManifest(yield* (yield* FileSystem.FileSystem).readFileString(from));
    }
    const response = yield* (yield* HttpClient.HttpClient).get(from);
    if (response.status !== 200) return yield* Effect.fail(`HTTP ${response.status}`);
    return yield* decodeManifest(yield* response.text);
  },
  Effect.mapError(
    (cause) => new VmRootfsError({ detail: `Reading the manifest failed: ${cause}` }),
  ),
);

const output = (chunk: Uint8Array) => Effect.sync(() => process.stdout.write(chunk));
const capture = (command: string, args: ReadonlyArray<string>) =>
  runImageCommand(output, command, args, true).pipe(Effect.map((text) => text.trim()));

const inputsHash = Effect.fnUntraced(function* (architecture: GuestArchitecture) {
  const sources = yield* guestImageSources;
  const inputs = { "rootfs.ext4": yield* rootfsInputs(sources, architecture) };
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

const build = Effect.fn("vmRootfs.build")(function* (input: {
  readonly out: string;
  readonly fromManifest: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const directory = path.resolve(input.out);
  const { sources, inputs, hash } = yield* inputsHash(GUEST_ARCHITECTURE);
  const reproduce = Option.isSome(input.fromManifest)
    ? yield* readManifest(input.fromManifest.value)
    : undefined;
  if (reproduce !== undefined && reproduce.inputsHash !== hash) {
    return yield* new VmRootfsError({
      detail: `The manifest is of inputs ${reproduce.inputsHash}, this checkout's are ${hash}: check out ${reproduce.commit}.`,
    });
  }

  let sourceDateEpoch = reproduce?.sourceDateEpoch;
  if (sourceDateEpoch === undefined) {
    // A shallow checkout has no such commit; CI fetches the history.
    const epochText = yield* capture("git", ["log", "-1", "--format=%ct", "--", IMAGE_FOLDER]);
    sourceDateEpoch = Number(epochText);
    if (epochText === "" || !Number.isInteger(sourceDateEpoch)) {
      return yield* new VmRootfsError({
        detail: `No commit touches ${IMAGE_FOLDER} in this clone.`,
      });
    }
  }
  const found = yield* findGuestImageBuildTools(env.PATH);
  if ("missing" in found) {
    return yield* new VmRootfsError({ detail: `${found.missing} was not found.` });
  }

  const pinnedBase =
    reproduce === undefined
      ? undefined
      : `${reproduce.baseImage.reference}@${reproduce.baseImage.digest}`;
  let packages: ReadonlyArray<string> = [];
  let sourcesList = "";
  yield* buildGuestImage({
    directory,
    files: ["rootfs.ext4"],
    inputs,
    sources,
    rootfs: {
      build: found.tools,
      sourceDateEpoch,
      baseImage: pinnedBase,
      inspect: Effect.fn("vmRootfs.inspect")(function* (image) {
        sourcesList = yield* image.runBeside("cat", [`${image.mountPoint}/etc/apt/sources.list`]);
        const list = yield* image.runBeside("chroot", [
          image.mountPoint,
          "dpkg-query",
          "-W",
          "--showformat=${binary:Package}=${Version}\\n",
        ]);
        packages = list.split("\n").filter(Boolean).toSorted();
      }),
    },
    output,
  });
  if (packages.length === 0) {
    return yield* new VmRootfsError({ detail: "dpkg-query listed no packages." });
  }

  // repro-sources-list.sh points apt at snapshot.debian.org as of SOURCE_DATE_EPOCH.
  const aptSnapshot = /snapshot\.debian\.org\/archive\/debian\/(\w+) /.exec(sourcesList)?.[1];
  if (aptSnapshot === undefined) {
    return yield* new VmRootfsError({ detail: "apt did not install from snapshot.debian.org." });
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
    pinnedBase ?? reference,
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
    builtAt: DateTime.formatIso(yield* DateTime.now),
    aptSnapshot,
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
  if (reproduce !== undefined && reproduce.rootfs.sha256 !== manifest.rootfs.sha256) {
    return yield* new VmRootfsError({
      detail: `rootfs.ext4 is ${manifest.rootfs.sha256}, not the manifest's ${reproduce.rootfs.sha256}.`,
    });
  }
});

const command = Command.make("f10-vm-rootfs").pipe(
  Command.withDescription("Build the VM root filesystem F10 Code publishes for packaged servers."),
  Command.withSubcommands([
    Command.make(
      "hash",
      {
        arch: Flag.Literals("arch", ["x64", "arm64"]).pipe(
          Flag.withDescription("The image's architecture (default this host's)."),
          Flag.withDefault(GUEST_ARCHITECTURE),
        ),
      },
      ({ arch }) => inputsHash(arch).pipe(Effect.flatMap(({ hash }) => Console.log(hash))),
    ).pipe(
      Command.withDescription("Print the inputs hash, the folder under dl.f10code.app/vm/rootfs/."),
    ),
    Command.make(
      "build",
      {
        out: Flag.String("out").pipe(
          Flag.withDescription("Where to write rootfs.ext4, rootfs.ext4.zst and manifest.json."),
        ),
        fromManifest: Flag.String("from-manifest").pipe(
          Flag.withDescription(
            "Rebuild the image a manifest.json (URL or file) records, from its base image digest and SOURCE_DATE_EPOCH, and fail unless rootfs.ext4 matches it.",
          ),
          Flag.optional,
        ),
      },
      build,
    ).pipe(
      Command.withDescription(
        "Build this architecture's rootfs.ext4 with timestamps clamped to the image folder's last commit, compress it and write its manifest.",
      ),
    ),
  ]),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  NodeRuntime.runMain,
);
