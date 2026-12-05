/**
 * The VM image: the pinned Firecracker binary and guest kernel, and `rootfs.ext4`, built with
 * rootless Podman from `../image` and the Claude CLI the server's Agent SDK pins. Beside each file,
 * `<name>.inputs` records what it was made from, so a stale file is found without reading it.
 */
import type { VmSettings } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { findHostTool, SBIN_DIRECTORIES } from "./availability.ts";

/** A file of the image's build context. */
export interface GuestImageSource {
  readonly name: string;
  readonly content: string;
}

declare const __T3CODE_VM_GUEST_IMAGE__: ReadonlyArray<GuestImageSource> | undefined;

/** The Claude CLI the guest gets: the version the server's Agent SDK was built against. */
export interface GuestClaude {
  readonly version: string;
  readonly sha256: string;
}

const ClaudeManifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Struct({ "linux-x64": Schema.Struct({ checksum: Schema.String }) }),
});
export const decodeClaudeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeManifest),
);

/** The guest's Claude CLI, from the Agent SDK's `manifest.json`. */
export const guestClaudeFromManifest = (manifest: typeof ClaudeManifest.Type): GuestClaude => ({
  version: manifest.version,
  sha256: manifest.platforms["linux-x64"].checksum,
});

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

const CLAUDE_DOWNLOAD_BASE = "https://downloads.claude.ai/claude-code-releases";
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

const pinInputs = (pin: PinnedFile) => `${pin.url} ${pin.sha256}\n`;

export const guestImageInputs = Effect.fn("guestImage.inputs")(function* (input: {
  readonly sources: ReadonlyArray<GuestImageSource>;
  readonly claude: GuestClaude;
}) {
  const sourceLines = yield* Effect.forEach(input.sources, (source) =>
    sha256Hex(source.content).pipe(Effect.map((hash) => `${hash}  ${source.name}\n`)),
  );
  return {
    firecracker: pinInputs(PINNED_FILES.firecracker),
    vmlinux: pinInputs(PINNED_FILES.vmlinux),
    "rootfs.ext4": `${sourceLines.join("")}claude ${input.claude.version} ${input.claude.sha256}\n`,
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

const exec = Effect.fnUntraced(function* (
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
    yield* exec(output, "tar", ["-xzf", download, "-C", staging, "--", pin.archive.member]);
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
  readonly claude: GuestClaude;
  /** Needed only to build `rootfs.ext4`. */
  readonly tools: GuestImageBuildTools | undefined;
  readonly output: GuestImageOutput;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const run = (command: string, args: ReadonlyArray<string>, capture = false) =>
    exec(input.output, command, args, capture);

  const buildRootfs = Effect.fnUntraced(function* (target: string, tools: GuestImageBuildTools) {
    const { podman } = tools;
    const staging = yield* fs.makeTempDirectoryScoped({
      directory: input.directory,
      prefix: ".rootfs.ext4-",
    });
    const context = path.join(staging, "context");
    yield* fs.makeDirectory(context);
    for (const source of input.sources) {
      yield* fs.writeFileString(path.join(context, source.name), source.content);
    }
    yield* fs.makeDirectory(path.join(staging, "claude"));
    yield* ensurePinnedFile(
      path.join(staging, "claude", "claude"),
      {
        url: `${CLAUDE_DOWNLOAD_BASE}/${input.claude.version}/linux-x64/claude`,
        sha256: input.claude.sha256,
        mode: 0o755,
      },
      input.output,
    );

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
        "--build-context",
        `claude=${path.join(staging, "claude")}`,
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
