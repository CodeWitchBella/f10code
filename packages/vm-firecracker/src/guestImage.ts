// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest has no streaming hash, and the root filesystem is too big to hash in memory.
/**
 * The VM image: the host files (`hostFiles.ts`), and `rootfs.ext4` from `../image`,
 * built with rootless Podman (by `vp run vm:image`, or by CI for packaged servers to download).
 * Each image has its own folder, `<T3 home>/vm/images/<imageInputsHash>`; beside each file,
 * `<name>.inputs` records what it was made from.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WEBSITE_URL } from "@t3tools/shared/distribution";

import { findHostTool, SBIN_DIRECTORIES, vmImagesDirectory } from "./availability.ts";
import { type VmHostFileName, type VmHostFiles, vmHostFiles, vmHostFileUrl } from "./hostFiles.ts";

export { vmImagesDirectory };
export * from "./hostFiles.ts";

/** A file of the image's build context. */
export interface GuestImageSource {
  readonly name: string;
  readonly content: string;
}

declare const __T3CODE_VM_GUEST_IMAGE__: ReadonlyArray<GuestImageSource> | undefined;

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly mode: number;
}

const HOST_FILE_MODES: Readonly<Record<VmHostFileName, number>> = {
  firecracker: 0o755,
  "f10-vm-launch": 0o755,
  bwrap: 0o755,
  vmlinux: 0o644,
};

/** Where to download the host file `name` of `files`, and what it must be. */
export const pinnedHostFile = (files: VmHostFiles, name: VmHostFileName) => ({
  url: vmHostFileUrl(name, files[name].sha256),
  sha256: files[name].sha256,
  size: files[name].size,
  mode: HOST_FILE_MODES[name],
});

/**
 * The launcher pins this Firecracker and bwrap by sha256, so the three ship in one folder. A
 * sandboxed server's are the Flatpak's own, which the host VM broker runs, so it downloads none.
 */
export const VM_HOST_BINARIES = ["firecracker", "f10-vm-launch", "bwrap"] as const;

export const GUEST_IMAGE_FILES = [...VM_HOST_BINARIES, "vmlinux", "rootfs.ext4"] as const;
export type GuestImageFile = (typeof GUEST_IMAGE_FILES)[number];
export type GuestImageInputs = Readonly<Record<GuestImageFile, string>>;

// Extracting into a 64 GiB sparse file costs only the blocks written; resize2fs -M then shrinks it.
const ROOTFS_STAGING_SIZE = "64G";

export class VmImageChecksumError extends Schema.TaggedError<VmImageChecksumError>()(
  "VmImageChecksumError",
  { url: Schema.String, expected: Schema.String, actual: Schema.String },
) {
  override get message(): string {
    return `Checksum mismatch for ${this.url}: expected sha256 ${this.expected}, got ${this.actual}.`;
  }
}

export class VmImageCommandError extends Schema.TaggedError<VmImageCommandError>()(
  "VmImageCommandError",
  {
    /** The program only: its arguments are paths and URLs. */
    command: Schema.String,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `\`${this.command}\` exited with code ${this.exitCode}.`;
  }
}

export class VmImageDownloadError extends Schema.TaggedError<VmImageDownloadError>()(
  "VmImageDownloadError",
  { url: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `${this.url} ${this.detail}.`;
  }
}

/**
 * Where CI publishes each root filesystem, immutably: `<inputsHash>/manifest.json` and
 * `<inputsHash>/rootfs.ext4.zst` (scripts/f10-vm-rootfs.ts).
 */
export const VM_ROOTFS_BASE_URL = `${WEBSITE_URL}/vm/rootfs`;

/** What a server reads from a published `manifest.json`; the rest is the build's record. */
const RootfsManifest = Schema.Struct({
  inputsHash: Schema.String,
  rootfs: Schema.Struct({ sha256: Schema.String }),
  compressed: Schema.Struct({ size: Schema.Number }),
});

/** Whether this is a packaged server, whose bundle fixed the image's sources. */
export const GUEST_IMAGE_BUNDLED = typeof __T3CODE_VM_GUEST_IMAGE__ !== "undefined";

/** `../image`, which the server bundle inlines (`apps/server/vite.config.ts`). */
export const guestImageSources = Effect.gen(function* () {
  if (typeof __T3CODE_VM_GUEST_IMAGE__ !== "undefined") return __T3CODE_VM_GUEST_IMAGE__;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL("../image", import.meta.url));
  const names = (yield* fs.readDirectory(directory)).toSorted();
  return yield* Effect.forEach(names, (name) =>
    fs
      .readFileString(path.join(directory, name))
      .pipe(Effect.map((content) => ({ name, content }))),
  );
});

const sha256Hex = Effect.fnUntraced(function* (data: string | Uint8Array) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(
    Digest.sha256,
    typeof data === "string" ? new TextEncoder().encode(data) : data,
  );
});

// The record pins wrote before host files had a manifest, so existing files stay current.
const hostFileInputs = (files: VmHostFiles, name: VmHostFileName) =>
  `nix/flake.nix#${name} ${files[name].sha256}\n`;

/** What `rootfs.ext4` is made from. */
export const rootfsInputs = Effect.fn("guestImage.rootfsInputs")(function* (
  sources: ReadonlyArray<GuestImageSource>,
) {
  const sourceLines = yield* Effect.forEach(sources, (source) =>
    sha256Hex(source.content).pipe(Effect.map((hash) => `${hash}  ${source.name}\n`)),
  );
  return sourceLines.join("");
});

export const guestImageInputs = Effect.fn("guestImage.inputs")(function* (
  sources: ReadonlyArray<GuestImageSource>,
  files: VmHostFiles,
) {
  return {
    firecracker: hostFileInputs(files, "firecracker"),
    "f10-vm-launch": hostFileInputs(files, "f10-vm-launch"),
    bwrap: hostFileInputs(files, "bwrap"),
    vmlinux: hostFileInputs(files, "vmlinux"),
    "rootfs.ext4": yield* rootfsInputs(sources),
  } satisfies GuestImageInputs;
});

/** Names a root filesystem's build: its folder under {@link VM_ROOTFS_BASE_URL}. */
export const rootfsInputsHash = (inputs: Pick<GuestImageInputs, "rootfs.ext4">) =>
  sha256Hex(inputs["rootfs.ext4"]);

/**
 * Names an image's folder under `vm/images`. Unlike {@link rootfsInputsHash} it covers the pins
 * too, so servers that would make any of the files differently never share a folder.
 */
export const imageInputsHash = (inputs: GuestImageInputs) =>
  sha256Hex(GUEST_IMAGE_FILES.map((name) => `${name}\0${inputs[name]}`).join("\0"));

/** The folder in `baseDir`'s T3 home for an image made from `inputs`. */
export const imageDirectoryFor = Effect.fn("guestImage.directoryFor")(function* (
  baseDir: string,
  inputs: GuestImageInputs,
) {
  const path = yield* Path.Path;
  return path.join(vmImagesDirectory(baseDir, path), yield* imageInputsHash(inputs));
});

/** This server's image folder: the one for its own guest files and pins. */
export const currentImageDirectory = Effect.fn("guestImage.currentDirectory")(function* (
  baseDir: string,
) {
  return yield* imageDirectoryFor(
    baseDir,
    yield* guestImageInputs(yield* guestImageSources, yield* vmHostFiles),
  );
});

/** The files of `names` in `directory` that are missing or were made from other inputs. */
export const staleGuestImageFiles = Effect.fn("guestImage.staleFiles")(function* (
  directory: string,
  inputs: GuestImageInputs,
  names: ReadonlyArray<GuestImageFile> = GUEST_IMAGE_FILES,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.filter(names, (name) =>
    Effect.zipWith(
      fs.exists(path.join(directory, name)),
      fs.readFileString(path.join(directory, `${name}.inputs`)),
      (exists, recorded) => !exists || recorded !== inputs[name],
    ).pipe(Effect.orElseSucceed(() => true)),
  );
});

export interface GuestImageBuildTools {
  readonly podman: string;
  readonly mkfsExt4: string;
  readonly resize2fs: string;
}

/** The tools `rootfs.ext4` is built with, or the name of the first one `searchPath` lacks. */
export const findGuestImageBuildTools = Effect.fn("guestImage.findBuildTools")(function* (
  searchPath: string | undefined,
) {
  const podman = yield* findHostTool("podman", searchPath);
  if (podman === undefined) return { missing: "podman" } as const;
  const mkfsExt4 = yield* findHostTool("mkfs.ext4", searchPath, SBIN_DIRECTORIES);
  if (mkfsExt4 === undefined) return { missing: "mkfs.ext4" } as const;
  const resize2fs = yield* findHostTool("resize2fs", searchPath, SBIN_DIRECTORIES);
  if (resize2fs === undefined) return { missing: "resize2fs" } as const;
  return { tools: { podman, mkfsExt4, resize2fs } satisfies GuestImageBuildTools };
});

/** Where a build's command output and progress lines go. */
export type GuestImageOutput = (chunk: Uint8Array) => Effect.Effect<void>;

/** Told the size of each chunk a download receives. */
type OnBytes = (bytes: number) => Effect.Effect<void>;
const ignoreBytes: OnBytes = () => Effect.void;

const say = (output: GuestImageOutput, line: string) =>
  output(new TextEncoder().encode(`${line}\n`));

export const runImageCommand = Effect.fnUntraced(function* (
  output: GuestImageOutput,
  command: string,
  args: ReadonlyArray<string>,
  capture = false,
  env?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      stdin: "ignore",
      ...(env === undefined ? {} : { env, extendEnv: true }),
    }),
  );
  const [stdout, , exitCode] = yield* Effect.all(
    [
      capture
        ? child.stdout.pipe(Stream.decodeText(), Stream.mkString)
        : child.stdout.pipe(Stream.runForEach(output), Effect.as("")),
      child.stderr.pipe(Stream.runForEach(output)),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new VmImageCommandError({ command, exitCode: Number(exitCode) });
  }
  return stdout;
}, Effect.scoped);

const verify = Effect.fnUntraced(function* (file: string, url: string, expected: string) {
  const fs = yield* FileSystem.FileSystem;
  const actual = yield* sha256Hex(yield* fs.readFile(file));
  if (actual !== expected) return yield* new VmImageChecksumError({ url, expected, actual });
});

/**
 * Installs `pin` at `target` unless the file there already matches it (one built before records
 * existed is then only recorded); never leaves an unverified file.
 */
export const ensurePinnedFile = Effect.fn("guestImage.ensurePinnedFile")(function* (
  target: string,
  pin: PinnedFile,
  output: GuestImageOutput,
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
  yield* say(output, `Downloading ${pin.url}`);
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

const getRootfsFile = Effect.fnUntraced(function* (url: string, output: GuestImageOutput) {
  const client = yield* HttpClient.HttpClient;
  yield* say(output, `Downloading ${url}`);
  const response = yield* client
    .get(url)
    .pipe(
      Effect.mapError(
        (error) => new VmImageDownloadError({ url, detail: `could not be reached: ${error}` }),
      ),
    );
  if (response.status < 200 || response.status >= 300) {
    return yield* new VmImageDownloadError({ url, detail: `answered HTTP ${response.status}` });
  }
  return response;
});

/** The root filesystem CI published for `inputs` under `baseUrl`, from its manifest. */
export const publishedRootfs = Effect.fn("guestImage.publishedRootfs")(function* (
  inputs: Pick<GuestImageInputs, "rootfs.ext4">,
  baseUrl: string,
  output: GuestImageOutput,
) {
  const inputsHash = yield* rootfsInputsHash(inputs);
  const folder = `${baseUrl}/${inputsHash}`;
  const manifestUrl = `${folder}/manifest.json`;
  const manifest = yield* (yield* getRootfsFile(manifestUrl, output)).json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RootfsManifest)),
    Effect.mapError(
      (error) => new VmImageDownloadError({ url: manifestUrl, detail: `is invalid: ${error}` }),
    ),
  );
  if (manifest.inputsHash !== inputsHash) {
    return yield* new VmImageDownloadError({
      url: manifestUrl,
      detail: `names inputs ${manifest.inputsHash}`,
    });
  }
  return {
    url: `${folder}/rootfs.ext4.zst`,
    /** Of the decompressed file. */
    sha256: manifest.rootfs.sha256,
    downloadSize: manifest.compressed.size,
  };
});
type PublishedRootfs = Effect.Success<ReturnType<typeof publishedRootfs>>;

/** Installs `published` at `target` once it checks out; never leaves an unverified file. */
export const downloadRootfs = Effect.fn("guestImage.downloadRootfs")(function* (
  target: string,
  published: PublishedRootfs,
  output: GuestImageOutput,
  onBytes: OnBytes = ignoreBytes,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(target),
    prefix: `.${path.basename(target)}-`,
  });
  const file = path.join(staging, "rootfs.ext4");
  const { url } = published;
  const hash = NodeCrypto.createHash("sha256");
  yield* (yield* getRootfsFile(url, output)).stream.pipe(
    Stream.tap((chunk) => onBytes(chunk.length)),
    Stream.mapError((error) => new VmImageDownloadError({ url, detail: `broke off: ${error}` })),
    NodeStream.pipeThroughDuplex({
      evaluate: () => NodeZlib.createZstdDecompress(),
      onError: (error) => new VmImageDownloadError({ url, detail: `is not valid zstd: ${error}` }),
    }),
    Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
    Stream.run(fs.sink(file)),
  );
  const actual = hash.digest("hex");
  if (actual !== published.sha256) {
    return yield* new VmImageChecksumError({ url, expected: published.sha256, actual });
  }
  yield* fs.chmod(file, 0o644);
  yield* fs.rename(file, target);
  return "downloaded" as const;
}, Effect.scoped);

const IMAGE_LABEL = "t3code-vm-image";

const asUuid = (hex: string) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;

type ImageCommand = ReturnType<typeof runImageCommand>;

/** The built image while `rootfs.ext4` is written from it. */
export interface BuiltGuestImage {
  readonly podman: string;
  readonly mountPoint: string;
  /** Runs a command where the mount is visible and file owners are the image's own. */
  readonly runBeside: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, Effect.Error<ImageCommand>, Effect.Services<ImageCommand>>;
}

/** How `rootfs.ext4` is made: built from the sources, or downloaded from CI's build of them. */
export type RootfsSource =
  | {
      readonly build: GuestImageBuildTools;
      /**
       * Clamps every timestamp in the image to this, toward a reproducible build. Unset, the
       * build stamps the current time, as local builds always have.
       */
      readonly sourceDateEpoch?: number | undefined;
      /** Replaces the Containerfile's base image, such as with the digest a manifest records. */
      readonly baseImage?: string | undefined;
      /** Reads what it needs from the built image before it is removed. */
      readonly inspect?: (
        image: BuiltGuestImage,
      ) => Effect.Effect<void, Effect.Error<ImageCommand>, Effect.Services<ImageCommand>>;
    }
  | { readonly download: string };

/**
 * Makes each of `files` in `directory` from `inputs`, then records them. Commands' output and
 * progress lines go to `output`. Running VMs keep the files they opened: each lands by rename.
 */
export const buildGuestImage = Effect.fn("guestImage.build")(function* (input: {
  readonly directory: string;
  readonly files: ReadonlyArray<GuestImageFile>;
  /** Needed for each of `files`. */
  readonly inputs: Partial<GuestImageInputs>;
  readonly sources: ReadonlyArray<GuestImageSource>;
  /** Needed only for the host files. */
  readonly hostFiles?: VmHostFiles | undefined;
  /** Needed only for `rootfs.ext4`. */
  readonly rootfs: RootfsSource | undefined;
  readonly output: GuestImageOutput;
  /** Told each whole percent of the downloads that arrives, when their sizes are known. */
  readonly onProgress?: (percent: number) => Effect.Effect<void>;
}) {
  const inputOf = (name: GuestImageFile) => {
    const recorded = input.inputs[name];
    return recorded === undefined
      ? Effect.die(`${name} needs its inputs`)
      : Effect.succeed(recorded);
  };
  const rootfsInputsOf = inputOf("rootfs.ext4").pipe(
    Effect.map((recorded) => ({ "rootfs.ext4": recorded })),
  );
  const hostFile = (name: VmHostFileName) =>
    input.hostFiles === undefined
      ? Effect.die(`${name} needs the host files`)
      : Effect.succeed(pinnedHostFile(input.hostFiles, name));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const run = (
    command: string,
    args: ReadonlyArray<string>,
    capture = false,
    env?: Readonly<Record<string, string>>,
  ) => runImageCommand(input.output, command, args, capture, env);

  const buildRootfs = Effect.fnUntraced(function* (
    target: string,
    source: Extract<RootfsSource, { readonly build: GuestImageBuildTools }>,
  ) {
    const tools = source.build;
    const { podman } = tools;
    const epoch = source.sourceDateEpoch;
    // mke2fs and resize2fs (e2fsprogs 1.47.1 and later) stamp the file system with it.
    const env = epoch === undefined ? undefined : { SOURCE_DATE_EPOCH: String(epoch) };
    // A fixed file system UUID and directory hash seed, so a build with SOURCE_DATE_EPOCH is
    // byte-for-byte the same each time; mke2fs otherwise picks them at random. Xattrs are left
    // out: the image has none of its own, only the build host's SELinux labels.
    const identity =
      epoch === undefined
        ? []
        : yield* rootfsInputsOf.pipe(
            Effect.flatMap(rootfsInputsHash),
            Effect.map((hash) => [
              "-U",
              asUuid(hash.slice(0, 32)),
              "-E",
              `hash_seed=${asUuid(hash.slice(32))},no_copy_xattrs`,
            ]),
          );
    // Rootless image mounts only exist inside podman's user namespace, where file owners are
    // the image's own (root is 0), so mkfs.ext4 must run there too. Root (CI's container) has
    // no such namespace, and podman refuses `unshare` there.
    const rootless = (yield* HostProcess.UserId) !== 0;
    const beside = (command: string, args: ReadonlyArray<string>, capture = false) =>
      rootless
        ? run(podman, ["unshare", command, ...args], capture, env)
        : run(command, args, capture, env);
    const staging = yield* fs.makeTempDirectoryScoped({
      directory: input.directory,
      prefix: ".rootfs.ext4-",
    });
    const context = path.join(staging, "context");
    yield* fs.makeDirectory(context);
    for (const source of input.sources) {
      yield* fs.writeFileString(path.join(context, source.name), source.content);
    }

    // An image a killed build left behind.
    yield* run(podman, ["image", "prune", "--force", "--filter", `label=${IMAGE_LABEL}`], true);
    const imageIdFile = path.join(staging, "image-id");
    const imageId = yield* Effect.acquireRelease(
      run(podman, [
        "build",
        "--label",
        IMAGE_LABEL,
        "--layers=false",
        "--force-rm",
        "--pull=missing",
        ...(epoch === undefined ? [] : [`--source-date-epoch=${epoch}`, "--rewrite-timestamp"]),
        ...(source.baseImage === undefined ? [] : [`--from=${source.baseImage}`]),
        "--iidfile",
        imageIdFile,
        "--file",
        path.join(context, "Containerfile"),
        context,
      ]).pipe(
        Effect.andThen(fs.readFileString(imageIdFile)),
        Effect.map((id) => id.trim()),
      ),
      (id) => run(podman, ["rmi", "--force", id], true).pipe(Effect.ignore),
    );
    const mountPoint = yield* Effect.acquireRelease(
      beside(podman, ["image", "mount", imageId], true).pipe(Effect.map((output) => output.trim())),
      () => beside(podman, ["image", "unmount", imageId], true).pipe(Effect.ignore),
    );
    if (source.inspect) {
      yield* source.inspect({
        podman,
        mountPoint,
        runBeside: (command, args) => beside(command, args, true),
      });
    }
    // Access and change times come from how this host's storage unpacked the base image, so a
    // reproducible build writes from a copy with every atime at SOURCE_DATE_EPOCH (mke2fs clamps
    // the copy's newer ctimes to it).
    const tree = epoch === undefined ? mountPoint : path.join(staging, "tree");
    if (epoch !== undefined) {
      // Its owners are the image's, which only podman's user namespace can remove.
      yield* Effect.acquireRelease(
        beside("sh", [
          "-c",
          'cp -a "$0/." "$1" && find "$1" -exec touch -h -a -d "@$2" {} +',
          mountPoint,
          tree,
          String(epoch),
        ]),
        () => beside("rm", ["-rf", tree], true).pipe(Effect.ignore),
      );
    }
    const image = path.join(staging, "rootfs.ext4");
    yield* say(input.output, "Writing rootfs.ext4");
    yield* beside(tools.mkfsExt4, [
      "-q",
      "-d",
      tree,
      "-L",
      "t3-rootfs",
      // Every VM mounts it read-only, so it needs no journal and no reserved blocks.
      "-O",
      "^has_journal",
      "-m",
      "0",
      ...identity,
      image,
      ROOTFS_STAGING_SIZE,
    ]);
    yield* run(tools.resize2fs, ["-M", image], false, env);
    yield* fs.rename(image, target);
    return "built" as const;
  }, Effect.scoped);

  yield* fs.makeDirectory(input.directory, { recursive: true });
  // Staging folders a killed build left behind.
  for (const entry of yield* fs.readDirectory(input.directory)) {
    if (GUEST_IMAGE_FILES.some((name) => entry.startsWith(`.${name}-`))) {
      yield* fs.remove(path.join(input.directory, entry), { recursive: true });
    }
  }
  const { onProgress, rootfs } = input;
  const published =
    input.files.includes("rootfs.ext4") && rootfs !== undefined && "download" in rootfs
      ? yield* publishedRootfs(yield* rootfsInputsOf, rootfs.download, input.output)
      : undefined;
  let total = published?.downloadSize ?? 0;
  for (const name of input.files) {
    if (name !== "rootfs.ext4") total += (yield* hostFile(name)).size;
  }
  let received = 0;
  let percent = -1;
  const onBytes = Effect.fnUntraced(function* (bytes: number) {
    received += bytes;
    if (onProgress === undefined || total === 0) return;
    const next = Math.min(100, Math.floor((received / total) * 100));
    if (next === percent) return;
    percent = next;
    yield* onProgress(next);
  });
  const results: Partial<Record<GuestImageFile, "verified" | "downloaded" | "built">> = {};
  for (const name of input.files) {
    const target = path.join(input.directory, name);
    const inputs = yield* inputOf(name);
    if (name === "rootfs.ext4") {
      if (published !== undefined) {
        results[name] = yield* downloadRootfs(target, published, input.output, onBytes);
      } else if (rootfs !== undefined && "build" in rootfs) {
        results[name] = yield* buildRootfs(target, rootfs);
      } else {
        return yield* Effect.die("rootfs.ext4 needs a source");
      }
    } else {
      const pin = yield* hostFile(name);
      const result = yield* ensurePinnedFile(target, pin, input.output, onBytes);
      if (result === "verified") yield* onBytes(pin.size);
      results[name] = result;
    }
    yield* fs.writeFileString(`${target}.inputs`, inputs);
  }
  return results;
});
