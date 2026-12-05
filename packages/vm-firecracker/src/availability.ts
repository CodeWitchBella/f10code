import type { VmAvailability, VmSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface VmHostFiles {
  readonly rootfs: string;
  readonly kernel: string;
  readonly firecracker: string;
}

export interface VmHostTools {
  readonly ssh: string;
  readonly sshKeygen: string;
  readonly mkfsExt4: string;
  readonly git: string;
  readonly mksquashfs: string;
}

export type VmHostProbe =
  | { readonly availability: VmAvailability & { readonly available: false } }
  | {
      readonly availability: VmAvailability & { readonly available: true };
      readonly files: VmHostFiles;
      readonly tools: VmHostTools;
    };

// e2fsprogs lives in sbin, which Debian leaves off user PATHs.
export const SBIN_DIRECTORIES = ["/usr/sbin", "/sbin"];

/** The executable `name` in the first directory of `searchPath`, then of `extra`, that has one. */
export const findHostTool = Effect.fnUntraced(function* (
  name: string,
  searchPath: string | undefined,
  extra: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = (searchPath ?? "").split(":").filter(path.isAbsolute);
  for (const directory of [...directories, ...extra]) {
    const candidate = path.join(directory, name);
    const executable = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
    if (executable) return candidate;
  }
  return undefined;
});

const unavailable = (
  reason: NonNullable<VmAvailability["reason"]>,
  detail?: string,
): VmHostProbe => ({
  availability: { available: false, reason, ...(detail === undefined ? {} : { detail }) },
});

/** Checks what a VM needs on this host, in the order a user would fix it. */
export const probeHost = Effect.fn("VmRuntime.probeHost")(function* (input: {
  readonly settings: VmSettings;
  readonly baseDir: string;
  readonly kvmDevice: string;
  readonly searchPath: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  // The guest kernel, Firecracker and the image build are pinned for x86_64 Linux only.
  if (platform !== "linux" || architecture !== "x64") return unavailable("unsupported-platform");

  const accessible = (file: string, writable: boolean) =>
    fs.access(file, { readable: true, writable }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const isFile = (file: string, executable: boolean) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File" && (!executable || (info.mode & 0o111) !== 0)),
      Effect.orElseSucceed(() => false),
    );
  const usable = (file: string, executable: boolean) =>
    path.isAbsolute(file)
      ? Effect.zipWith(accessible(file, false), isFile(file, executable), (a, b) => a && b)
      : Effect.succeed(false);

  if (!(yield* accessible(input.kvmDevice, true))) {
    return unavailable("kvm-unavailable", input.kvmDevice);
  }

  const images =
    input.settings.imagesDirectory === ""
      ? path.join(input.baseDir, "vm", "images")
      : input.settings.imagesDirectory;
  const files: VmHostFiles = {
    rootfs: input.settings.rootfsPath || path.join(images, "rootfs.ext4"),
    kernel: input.settings.kernelPath || path.join(images, "vmlinux"),
    firecracker: input.settings.firecrackerPath || path.join(images, "firecracker"),
  };
  if (!(yield* usable(files.rootfs, false))) return unavailable("rootfs-missing", files.rootfs);
  if (!(yield* usable(files.kernel, false))) return unavailable("kernel-missing", files.kernel);
  if (!(yield* usable(files.firecracker, true))) {
    return unavailable("firecracker-missing", files.firecracker);
  }

  const findTool = (name: string, extra: ReadonlyArray<string>) =>
    findHostTool(name, input.searchPath, extra);
  const ssh = yield* findTool("ssh", []);
  if (ssh === undefined) return unavailable("host-tool-missing", "ssh");
  const sshKeygen = yield* findTool("ssh-keygen", []);
  if (sshKeygen === undefined) return unavailable("host-tool-missing", "ssh-keygen");
  const mkfsExt4 = yield* findTool("mkfs.ext4", SBIN_DIRECTORIES);
  if (mkfsExt4 === undefined) return unavailable("host-tool-missing", "mkfs.ext4");
  const git = yield* findTool("git", []);
  if (git === undefined) return unavailable("host-tool-missing", "git");
  const mksquashfs = yield* findTool("mksquashfs", []);
  if (mksquashfs === undefined) return unavailable("host-tool-missing", "mksquashfs");

  return {
    availability: { available: true },
    files,
    tools: { ssh, sshKeygen, mkfsExt4, git, mksquashfs },
  } satisfies VmHostProbe;
});
