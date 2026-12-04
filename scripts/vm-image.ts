#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly mode: number;
  /** The URL serves a .tgz; install `member` from it after checking the archive itself. */
  readonly archive?: { readonly sha256: string; readonly member: string };
}

const FIRECRACKER_VERSION = "v1.18.0";
const FIRECRACKER_RELEASE = `firecracker-${FIRECRACKER_VERSION}-x86_64`;

const PINNED_FILES = {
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

const CLAUDE_DOWNLOAD_BASE = "https://downloads.claude.ai/claude-code-releases";
// Extracting into a 64 GiB sparse file costs only the blocks written; resize2fs -M then shrinks it.
const ROOTFS_STAGING_SIZE = "64G";

class VmImageChecksumError extends Schema.TaggedError<VmImageChecksumError>()(
  "VmImageChecksumError",
  { url: Schema.String, expected: Schema.String, actual: Schema.String },
) {
  override get message(): string {
    return `Checksum mismatch for ${this.url}: expected sha256 ${this.expected}, got ${this.actual}.`;
  }
}

class VmImageCommandError extends Schema.TaggedError<VmImageCommandError>()("VmImageCommandError", {
  /** The program only: its arguments are paths and URLs. */
  command: Schema.String,
  exitCode: Schema.Number,
}) {
  override get message(): string {
    return `\`${this.command}\` exited with code ${this.exitCode}.`;
  }
}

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

const exec = Effect.fn("vmImage.exec")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly stdout?: "inherit" | "pipe"; readonly cwd?: string } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdin: "ignore",
      stdout: options.stdout ?? "inherit",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new VmImageCommandError({ command, exitCode: Number(exitCode) });
  }
  return stdout;
}, Effect.scoped);

const sha256File = Effect.fn("vmImage.sha256File")(function* (file: string) {
  const output = yield* exec("sha256sum", ["--", file], { stdout: "pipe" });
  // sha256sum prefixes the line with a backslash when it escapes the file name.
  return /^\\?([0-9a-f]{64}) /.exec(output)?.[1] ?? "";
});

const verify = Effect.fn("vmImage.verify")(function* (file: string, url: string, expected: string) {
  const actual = yield* sha256File(file);
  if (actual !== expected) return yield* new VmImageChecksumError({ url, expected, actual });
});

/** Install `pin` at `target` unless the file there already matches; never leaves an unverified file. */
export const ensurePinnedFile = Effect.fn("vmImage.ensurePinnedFile")(function* (
  target: string,
  pin: PinnedFile,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* fs.exists(target)) && (yield* sha256File(target)) === pin.sha256) {
    return "verified" as const;
  }
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(target),
    prefix: `.${path.basename(target)}-`,
  });
  const download = path.join(staging, "download");
  yield* Console.log(`Downloading ${pin.url}`);
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const response = yield* client.get(pin.url);
  yield* response.stream.pipe(Stream.run(fs.sink(download)));
  let file = download;
  if (pin.archive) {
    yield* verify(download, pin.url, pin.archive.sha256);
    yield* exec("tar", ["-xzf", download, "-C", staging, "--", pin.archive.member]);
    file = path.join(staging, pin.archive.member);
  }
  yield* verify(file, pin.url, pin.sha256);
  yield* fs.chmod(file, pin.mode);
  yield* fs.rename(file, target);
  return "downloaded" as const;
}, Effect.scoped);

const ClaudeManifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Struct({ "linux-x64": Schema.Struct({ checksum: Schema.String }) }),
});
const decodeClaudeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeManifest));

const repoPath = Effect.fn("vmImage.repoPath")(function* (relative: string) {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL(`../${relative}`, import.meta.url));
});

/** The guest CLI is the version the server's Agent SDK was built against, checked against its manifest. */
const claudePin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const manifest = yield* repoPath(
    "apps/server/node_modules/@anthropic-ai/claude-agent-sdk/manifest.json",
  ).pipe(Effect.flatMap(fs.readFileString), Effect.flatMap(decodeClaudeManifest));
  return {
    version: manifest.version,
    pin: {
      url: `${CLAUDE_DOWNLOAD_BASE}/${manifest.version}/linux-x64/claude`,
      sha256: manifest.platforms["linux-x64"].checksum,
      mode: 0o755,
    } satisfies PinnedFile,
  };
});

const resolveTool = Effect.fn("vmImage.resolveTool")(function* (
  name: VmImageToolMissingError["tool"],
) {
  const env = yield* HostProcess.Environment;
  // e2fsprogs lives in /usr/sbin, which some distributions leave off a user's PATH.
  const resolved = yield* resolveCommandPath(name, {
    env: { ...env, PATH: `${env.PATH ?? ""}:/usr/sbin:/sbin` },
  });
  if (resolved === null) {
    return yield* new VmImageToolMissingError({ tool: name });
  }
  return resolved;
});

/** Rebuilds only when the guest files or the Claude pin change; delete rootfs.ext4 to force one. */
const ensureRootfs = Effect.fn("vmImage.ensureRootfs")(function* (outDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const podman = yield* resolveTool("podman");
  const mkfs = yield* resolveTool("mkfs.ext4");
  const resize2fs = yield* resolveTool("resize2fs");
  const contextDir = yield* repoPath("scripts/vm-image");
  const claude = yield* claudePin;
  const target = path.join(outDir, "rootfs.ext4");
  const inputsPath = `${target}.inputs`;
  const contextEntries = yield* fs.readDirectory(contextDir, { recursive: true });
  const contextFiles = yield* Effect.filter(contextEntries.toSorted(), (entry) =>
    fs.stat(path.join(contextDir, entry)).pipe(Effect.map((info) => info.type === "File")),
  );
  const inputs =
    (yield* exec("sha256sum", ["--", ...contextFiles], { stdout: "pipe", cwd: contextDir })) +
    `claude ${claude.version} ${claude.pin.sha256}\n`;
  const builtInputs = yield* fs.readFileString(inputsPath).pipe(Effect.orElseSucceed(() => null));
  if ((yield* fs.exists(target)) && builtInputs === inputs) return "up to date" as const;

  const staging = yield* fs.makeTempDirectoryScoped({ directory: outDir, prefix: ".rootfs-" });
  yield* fs.makeDirectory(path.join(staging, "claude"));
  yield* ensurePinnedFile(path.join(staging, "claude", "claude"), claude.pin);

  const imageIdFile = path.join(staging, "image-id");
  const imageId = yield* Effect.acquireRelease(
    exec(podman, [
      "build",
      "--layers=false",
      "--force-rm",
      "--pull=missing",
      "--build-context",
      `claude=${path.join(staging, "claude")}`,
      "--iidfile",
      imageIdFile,
      "--file",
      path.join(contextDir, "Containerfile"),
      contextDir,
    ]).pipe(
      Effect.andThen(fs.readFileString(imageIdFile)),
      Effect.map((id) => id.trim()),
    ),
    (id) => exec(podman, ["rmi", "--force", id], { stdout: "pipe" }).pipe(Effect.ignore),
  );
  // Rootless image mounts only exist inside podman's user namespace, where file owners are
  // the image's own (root is 0), so mkfs.ext4 must run there too.
  const mountPoint = yield* Effect.acquireRelease(
    exec(podman, ["unshare", podman, "image", "mount", imageId], { stdout: "pipe" }).pipe(
      Effect.map((output) => output.trim()),
    ),
    () =>
      exec(podman, ["unshare", podman, "image", "unmount", imageId], { stdout: "pipe" }).pipe(
        Effect.ignore,
      ),
  );
  const image = path.join(staging, "rootfs.ext4");
  yield* Console.log("Writing rootfs.ext4");
  yield* exec(podman, [
    "unshare",
    mkfs,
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
  yield* exec(resize2fs, ["-M", image], { stdout: "pipe" });
  yield* fs.rename(image, target);
  yield* fs.writeFileString(inputsPath, inputs);
  return "built" as const;
}, Effect.scoped);

const buildVmImage = Effect.fn("vmImage.build")(function* (input: {
  readonly out: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  if (platform !== "linux" || architecture !== "x64") {
    return yield* new VmImageUnsupportedHostError({ platform, architecture });
  }
  const home = yield* HostProcess.HomeDirectory;
  const outDir = Option.match(input.out, {
    onNone: () => path.join(home, ".t3", "vm", "images"),
    onSome: (out) => path.resolve(out),
  });
  yield* fs.makeDirectory(outDir, { recursive: true });
  const results = {
    firecracker: yield* ensurePinnedFile(
      path.join(outDir, "firecracker"),
      PINNED_FILES.firecracker,
    ),
    vmlinux: yield* ensurePinnedFile(path.join(outDir, "vmlinux"), PINNED_FILES.vmlinux),
    "rootfs.ext4": yield* ensureRootfs(outDir),
  };
  yield* Console.log(`VM image ready in ${outDir}`);
  for (const [name, result] of Object.entries(results)) {
    yield* Console.log(`  ${name.padEnd(12)} ${result}`);
  }
});

const command = Command.make(
  "vm-image",
  {
    out: Flag.String("out").pipe(
      Flag.withDescription("Images directory (default ~/.t3/vm/images)."),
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
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
