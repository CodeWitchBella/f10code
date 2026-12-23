import type { VmAvailability, VmKvmFix } from "@t3tools/contracts";
import { HOST_FILES_BUNDLED } from "@t3tools/host-files/manifest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const KVM_DEVICE = "/dev/kvm";

/** The host's os-release, as a sandboxed server sees it and as any other does. */
export const hostOsRelease = (sandboxed: boolean) =>
  sandboxed ? "/run/host/os-release" : "/etc/os-release";

export interface VmHostFiles {
  readonly rootfs: string;
  readonly kernel: string;
  readonly firecracker: string;
}

export interface VmHostTools {
  readonly mkfsExt4: string;
  readonly git: string;
  readonly mksquashfs: string;
  /** Isolated only: grants each VM's uid its own files. */
  readonly setfacl: string | undefined;
}

export type VmHostProbe =
  | { readonly availability: VmAvailability & { readonly available: false } }
  | {
      readonly availability: VmAvailability & { readonly available: true };
      readonly files: VmHostFiles;
      readonly tools: VmHostTools;
    };

/**
 * Where the VM images are, one folder per image (`currentImageDirectory`): a packaged server
 * downloads its own, and `vp run vm:image` builds the checkout's.
 */
export const vmImagesDirectory = (baseDir: string, path: Path.Path) =>
  path.join(baseDir, "vm", "images");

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
  kvmFix?: VmKvmFix,
): VmHostProbe => ({
  availability: {
    available: false,
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(kvmFix === undefined ? {} : { kvmFix }),
  },
});

/** Checks what a VM needs on this host, in the order a user would fix it. */
export const probeHost = Effect.fn("VmRuntime.probeHost")(function* (input: {
  /** The server's own image folder. */
  readonly imageDirectory: string;
  /** Where its Firecracker is: the image folder, or the Flatpak's own (`VmLauncherHost`). */
  readonly binaryDirectory: string;
  readonly kvmDevice: string;
  readonly searchPath: string | undefined;
  /** Why the server has no guest agent to give a VM, as `guestAgentDrive.missingGuestAgent`. */
  readonly missingGuestAgent: Effect.Effect<{ readonly detail?: string } | undefined>;
  /** The image's missing files are built before a VM boots, so they don't make VMs unavailable. */
  readonly buildsMissingImage: boolean;
  /** The user manager's socket VMs run under, undefined when it can't be named. */
  readonly userManagerSocket: string | undefined;
  /** VMs run isolated, as their slots' own uids, which needs `setfacl` too. */
  readonly isolated: boolean;
  /**
   * KVM and the user manager as a sandboxed server's host VM broker found them on the host, where
   * its VMs run; unset, this host's `kvmDevice` and `userManagerSocket` are checked.
   */
  readonly reported?:
    | {
        readonly kvm: boolean;
        readonly userManager: boolean;
        /** Null: the launcher package isn't installed. */
        readonly systemLauncher: object | null;
      }
    | undefined;
  /** The file naming the host's distribution (`hostOsRelease`). */
  readonly osRelease: string;
  /** The apt suite whose launcher package matches this server; unset, stable. */
  readonly aptSuite: "stable" | "nightly" | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  // Released bundles name x86_64 host files only; an arm64 checkout builds its own.
  const supported = architecture === "x64" || (architecture === "arm64" && !HOST_FILES_BUNDLED);
  if (platform !== "linux" || !supported) return unavailable("unsupported-platform");
  const missingAgent = yield* input.missingGuestAgent;
  if (missingAgent !== undefined) return unavailable("guest-agent-missing", missingAgent.detail);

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

  const reported = input.reported;
  if (!(reported?.kvm ?? (yield* accessible(input.kvmDevice, true)))) {
    // The broker's report doesn't tell a missing device from a refused one. On Ubuntu without the
    // launcher package it is refused, and VMs need the package anyway.
    const denied =
      reported === undefined
        ? yield* fs.exists(input.kvmDevice).pipe(Effect.orElseSucceed(() => false))
        : reported.systemLauncher === null;
    const ubuntu =
      denied &&
      (yield* fs.readFileString(input.osRelease).pipe(
        Effect.map((text) => /^ID(?:_LIKE)?=.*\bubuntu\b/mu.test(text)),
        Effect.orElseSucceed(() => false),
      ));
    const kvmFix: VmKvmFix | undefined = ubuntu
      ? { type: "launcher-package", suite: input.aptSuite ?? "stable" }
      : denied && reported === undefined
        ? { type: "kvm-group" }
        : undefined;
    return unavailable("kvm-unavailable", input.kvmDevice, kvmFix);
  }
  // Without lingering, a headless server's user manager exists only while the user is logged in.
  const userManager = input.userManagerSocket;
  if (reported !== undefined) {
    if (!reported.userManager) return unavailable("systemd-user-manager-missing");
  } else if (
    userManager === undefined ||
    !(yield* fs.exists(userManager).pipe(Effect.orElseSucceed(() => false)))
  ) {
    return unavailable("systemd-user-manager-missing", userManager);
  }

  const images = input.imageDirectory;
  const files: VmHostFiles = {
    rootfs: path.join(images, "rootfs.ext4"),
    kernel: path.join(images, "vmlinux"),
    firecracker: path.join(input.binaryDirectory, "firecracker"),
  };
  if (!input.buildsMissingImage) {
    if (!(yield* usable(files.rootfs, false))) return unavailable("rootfs-missing", files.rootfs);
    if (!(yield* usable(files.kernel, false))) return unavailable("kernel-missing", files.kernel);
    if (!(yield* usable(files.firecracker, true))) {
      return unavailable("firecracker-missing", files.firecracker);
    }
  }

  const findTool = (name: string, extra: ReadonlyArray<string>) =>
    findHostTool(name, input.searchPath, extra);
  const mkfsExt4 = yield* findTool("mkfs.ext4", SBIN_DIRECTORIES);
  if (mkfsExt4 === undefined)
    return unavailable("host-tool-missing", "mkfs.ext4 (package e2fsprogs)");
  const git = yield* findTool("git", []);
  if (git === undefined) return unavailable("host-tool-missing", "git");
  const mksquashfs = yield* findTool("mksquashfs", []);
  if (mksquashfs === undefined) {
    return unavailable("host-tool-missing", "mksquashfs (package squashfs-tools)");
  }
  const setfacl = input.isolated ? yield* findTool("setfacl", []) : undefined;
  if (input.isolated && setfacl === undefined) {
    return unavailable("host-tool-missing", "setfacl (package acl)");
  }

  return {
    availability: { available: true },
    files,
    tools: { mkfsExt4, git, mksquashfs, setfacl },
  } satisfies VmHostProbe;
});
