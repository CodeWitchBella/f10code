/**
 * The VM image: the pinned Firecracker binary and guest kernel, and `rootfs.ext4`, built with
 * rootless Podman from `../image`. Beside each file, `<name>.inputs` records what it was made from,
 * so a stale file is found without reading it. The guest's Claude comes on its own drive.
 */
import type { VmSettings } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { findHostTool, SBIN_DIRECTORIES } from "./availability.ts";

/** A file of the image's build context. */
export interface GuestImageSource {
  readonly name: string;
  readonly content: string | Uint8Array;
}

/** The server bundle's form of a source: the guest agent travels gzipped and base64-encoded. */
export interface BundledGuestImageSource {
  readonly name: string;
  readonly content: string;
  readonly gzipBase64?: true;
}

declare const __T3CODE_VM_GUEST_IMAGE__: ReadonlyArray<BundledGuestImageSource> | undefined;

/** The guest agent's name in the build context; the Containerfile copies it in. */
export const GUEST_AGENT_SOURCE = "t3-vm-agent";
/** Where `cargo build --release --target x86_64-unknown-linux-musl` in native/vm-agent puts it. */
export const GUEST_AGENT_BUILD_PATH =
  "native/vm-agent/target/x86_64-unknown-linux-musl/release/t3-vm-agent";

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly mode: number;
  /** The URL serves a .tgz; install `member` from it after checking the archive itself. */
  readonly archive?: { readonly sha256: string; readonly member: string };
}

const FIRECRACKER_VERSION = "v1.18.0";
const FIRECRACKER_RELEASE = `firecracker-${FIRECRACKER_VERSION}-x86_64`;

export const PINNED_FILES = {
  firecracker: {
    url: `https://github.com/firecracker-microvm/firecracker/releases/download/${FIRECRACKER_VERSION}/${FIRECRACKER_RELEASE}.tgz`,
    sha256: "b33f46cd6d88834cf6a4f8d184f08f219809c636236bffd286d233a60602a2ba",
    mode: 0o755,
    archive: {
      sha256: "1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd",
      member: `release-${FIRECRACKER_VERSION}-x86_64/${FIRECRACKER_RELEASE}`,
    },
  },
  // Firecracker CI guest kernel 6.18 (supported until 2028): virtio-vsock, ext4 and devtmpfs built in.
  vmlinux: {
    url: "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261125-454a9e84e707-0/x86_64/vmlinux-6.18.62",
    sha256: "a05918a04e7e6a62b09d7ba6a5cc5c192c6b6cf3bbc8a7278906dc93bf066ddc",
    mode: 0o644,
  },
} satisfies Record<string, PinnedFile>;

export const GUEST_IMAGE_FILES = ["firecracker", "vmlinux", "rootfs.ext4"] as const;
export type GuestImageFile = (typeof GUEST_IMAGE_FILES)[number];
export type GuestImageInputs = Readonly<Record<GuestImageFile, string>>;

/** The images folder T3 Code keeps current: the default one, while no setting points elsewhere. */
export const managedImagesDirectory = (
  settings: Pick<VmSettings, "imagesDirectory" | "rootfsPath" | "kernelPath" | "firecrackerPath">,
  baseDir: string,
  path: Path.Path,
) =>
  settings.imagesDirectory === "" &&
  settings.rootfsPath === "" &&
  settings.kernelPath === "" &&
  settings.firecrackerPath === ""
    ? path.join(baseDir, "vm", "images")
    : undefined;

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

export class VmGuestAgentMissingError extends Schema.TaggedError<VmGuestAgentMissingError>()(
  "VmGuestAgentMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return `The guest agent isn't built (${this.path}). \`vp run vm:image\` builds it.`;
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

/** Whether this is a packaged server, whose bundle fixed the image's sources. */
export const GUEST_IMAGE_BUNDLED = typeof __T3CODE_VM_GUEST_IMAGE__ !== "undefined";

const gunzipBase64 = (content: string) =>
  Effect.promise(async () => {
    const compressed = new Uint8Array(Result.getOrThrow(Base64.decode(content)));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  });

/**
 * `../image` and the guest agent's static binary, which the server bundle inlines
 * (`apps/server/vite.config.ts`). Sorted by name.
 */
export const guestImageSources = Effect.gen(function* () {
  if (typeof __T3CODE_VM_GUEST_IMAGE__ !== "undefined") {
    if (!__T3CODE_VM_GUEST_IMAGE__.some((source) => source.name === GUEST_AGENT_SOURCE)) {
      return yield* new VmGuestAgentMissingError({ path: GUEST_AGENT_BUILD_PATH });
    }
    return yield* Effect.forEach(
      __T3CODE_VM_GUEST_IMAGE__,
      (source): Effect.Effect<GuestImageSource> =>
        source.gzipBase64
          ? gunzipBase64(source.content).pipe(
              Effect.map((content) => ({ name: source.name, content })),
            )
          : Effect.succeed(source),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL("../image", import.meta.url));
  const names = yield* fs.readDirectory(directory);
  const files = yield* Effect.forEach(names, (name) =>
    fs
      .readFileString(path.join(directory, name))
      .pipe(Effect.map((content): GuestImageSource => ({ name, content }))),
  );
  const agentPath = path.join(
    yield* path.fromFileUrl(new URL("../../..", import.meta.url)),
    GUEST_AGENT_BUILD_PATH,
  );
  const agent = yield* fs
    .readFile(agentPath)
    .pipe(Effect.mapError(() => new VmGuestAgentMissingError({ path: agentPath })));
  return [...files, { name: GUEST_AGENT_SOURCE, content: agent }].toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
});

const sha256Hex = Effect.fnUntraced(function* (data: string | Uint8Array) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(
    Digest.sha256,
    typeof data === "string" ? new TextEncoder().encode(data) : data,
  );
});

const pinInputs = (pin: PinnedFile) => `${pin.url} ${pin.sha256}\n`;

export const guestImageInputs = Effect.fn("guestImage.inputs")(function* (
  sources: ReadonlyArray<GuestImageSource>,
) {
  const sourceLines = yield* Effect.forEach(sources, (source) =>
    sha256Hex(source.content).pipe(Effect.map((hash) => `${hash}  ${source.name}\n`)),
  );
  return {
    firecracker: pinInputs(PINNED_FILES.firecracker),
    vmlinux: pinInputs(PINNED_FILES.vmlinux),
    "rootfs.ext4": sourceLines.join(""),
  } satisfies GuestImageInputs;
});

/** The files in `directory` that are missing or were made from other inputs. */
export const staleGuestImageFiles = Effect.fn("guestImage.staleFiles")(function* (
  directory: string,
  inputs: GuestImageInputs,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.filter(GUEST_IMAGE_FILES, (name) =>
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

const say = (output: GuestImageOutput, line: string) =>
  output(new TextEncoder().encode(`${line}\n`));

export const runImageCommand = Effect.fnUntraced(function* (
  output: GuestImageOutput,
  command: string,
  args: ReadonlyArray<string>,
  capture = false,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { stdin: "ignore" }));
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

/**
 * Compiles the guest agent with cargo into `GUEST_AGENT_BUILD_PATH` (a no-op when current), for
 * `vp run vm:image` and the server build. Needs the `x86_64-unknown-linux-musl` Rust target.
 */
export const buildGuestAgent = Effect.fn("guestImage.buildGuestAgent")(function* (
  repoRoot: string,
  output: GuestImageOutput,
) {
  const path = yield* Path.Path;
  yield* runImageCommand(output, "cargo", [
    "build",
    "--release",
    "--locked",
    "--target",
    "x86_64-unknown-linux-musl",
    "--manifest-path",
    path.join(repoRoot, "native/vm-agent/Cargo.toml"),
  ]);
});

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
  yield* response.stream.pipe(Stream.run(fs.sink(download)));
  let file = download;
  if (pin.archive) {
    yield* verify(download, pin.url, pin.archive.sha256);
    yield* runImageCommand(output, "tar", [
      "-xzf",
      download,
      "-C",
      staging,
      "--",
      pin.archive.member,
    ]);
    file = path.join(staging, pin.archive.member);
  }
  yield* verify(file, pin.url, pin.sha256);
  yield* fs.chmod(file, pin.mode);
  yield* fs.rename(file, target);
  return "downloaded" as const;
}, Effect.scoped);

const IMAGE_LABEL = "t3code-vm-image";

/**
 * Makes each of `files` in `directory` from `inputs`, then records them. Commands' output and
 * progress lines go to `output`. Running VMs keep the files they opened: each lands by rename.
 */
export const buildGuestImage = Effect.fn("guestImage.build")(function* (input: {
  readonly directory: string;
  readonly files: ReadonlyArray<GuestImageFile>;
  readonly inputs: GuestImageInputs;
  readonly sources: ReadonlyArray<GuestImageSource>;
  /** Needed only to build `rootfs.ext4`. */
  readonly tools: GuestImageBuildTools | undefined;
  readonly output: GuestImageOutput;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const run = (command: string, args: ReadonlyArray<string>, capture = false) =>
    runImageCommand(input.output, command, args, capture);

  const buildRootfs = Effect.fnUntraced(function* (target: string, tools: GuestImageBuildTools) {
    const { podman } = tools;
    const staging = yield* fs.makeTempDirectoryScoped({
      directory: input.directory,
      prefix: ".rootfs.ext4-",
    });
    const context = path.join(staging, "context");
    yield* fs.makeDirectory(context);
    for (const source of input.sources) {
      const file = path.join(context, source.name);
      yield* typeof source.content === "string"
        ? fs.writeFileString(file, source.content)
        : fs.writeFile(file, source.content);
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
    // Rootless image mounts only exist inside podman's user namespace, where file owners are
    // the image's own (root is 0), so mkfs.ext4 must run there too.
    const mountPoint = yield* Effect.acquireRelease(
      run(podman, ["unshare", podman, "image", "mount", imageId], true).pipe(
        Effect.map((output) => output.trim()),
      ),
      () => run(podman, ["unshare", podman, "image", "unmount", imageId], true).pipe(Effect.ignore),
    );
    const image = path.join(staging, "rootfs.ext4");
    yield* say(input.output, "Writing rootfs.ext4");
    yield* run(podman, [
      "unshare",
      tools.mkfsExt4,
      "-q",
      "-d",
      mountPoint,
      "-L",
      "t3-rootfs",
      // Every VM mounts it read-only, so it needs no journal and no reserved blocks.
      "-O",
      "^has_journal",
      "-m",
      "0",
      image,
      ROOTFS_STAGING_SIZE,
    ]);
    yield* run(tools.resize2fs, ["-M", image]);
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
  const results: Partial<Record<GuestImageFile, "verified" | "downloaded" | "built">> = {};
  for (const name of input.files) {
    const target = path.join(input.directory, name);
    if (name === "rootfs.ext4") {
      if (input.tools === undefined) return yield* Effect.die("rootfs.ext4 needs build tools");
      results[name] = yield* buildRootfs(target, input.tools);
    } else {
      results[name] = yield* ensurePinnedFile(target, PINNED_FILES[name], input.output);
    }
    yield* fs.writeFileString(`${target}.inputs`, input.inputs[name]);
  }
  return results;
});
