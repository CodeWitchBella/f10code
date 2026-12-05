import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type VmSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { probeHost } from "./availability.ts";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-availability-" });
  const images = path.join(baseDir, "vm", "images");
  const bin = path.join(baseDir, "bin");
  const kvm = path.join(baseDir, "kvm");
  yield* fs.makeDirectory(images, { recursive: true });
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(kvm, "");
  const writeExecutable = (file: string) =>
    fs.writeFileString(file, "#!/bin/sh\n").pipe(Effect.andThen(fs.chmod(file, 0o755)));
  yield* fs.writeFileString(path.join(images, "rootfs.ext4"), "");
  yield* fs.writeFileString(path.join(images, "vmlinux"), "");
  yield* writeExecutable(path.join(images, "firecracker"));
  for (const tool of ["ssh", "ssh-keygen", "mkfs.ext4", "git", "mksquashfs"]) {
    yield* writeExecutable(path.join(bin, tool));
  }
  const probe = (
    settings: Partial<VmSettings> = {},
    kvmDevice = kvm,
    host: { platform: NodeJS.Platform; architecture: NodeJS.Architecture } = {
      platform: "linux",
      architecture: "x64",
    },
  ) =>
    probeHost({
      settings: { ...DEFAULT_SERVER_SETTINGS.vm, ...settings },
      baseDir,
      kvmDevice,
      searchPath: bin,
    }).pipe(
      Effect.map((probe) => probe.availability),
      Effect.provideService(HostProcess.Platform, host.platform),
      Effect.provideService(HostProcess.Architecture, host.architecture),
    );
  return { fs, path, baseDir, images, bin, kvm, probe };
});

describe("VM availability", () => {
  it.effect("is available with KVM, the default images and the host tools", () =>
    Effect.gen(function* () {
      const { probe } = yield* setup;
      assert.deepEqual(yield* probe(), { available: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names the first thing missing", () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, images, bin, probe } = yield* setup;
      const elsewhere = path.join(baseDir, "elsewhere");
      assert.deepEqual(yield* probe({}, path.join(baseDir, "no-kvm")), {
        available: false,
        reason: "kvm-unavailable",
        detail: path.join(baseDir, "no-kvm"),
      });
      assert.deepEqual(yield* probe({ imagesDirectory: elsewhere }), {
        available: false,
        reason: "rootfs-missing",
        detail: path.join(elsewhere, "rootfs.ext4"),
      });
      assert.deepEqual(yield* probe({ kernelPath: "vmlinux" }), {
        available: false,
        reason: "kernel-missing",
        detail: "vmlinux",
      });
      yield* fs.chmod(path.join(images, "firecracker"), 0o644);
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "firecracker-missing",
        detail: path.join(images, "firecracker"),
      });
      yield* fs.chmod(path.join(images, "firecracker"), 0o755);
      yield* fs.remove(path.join(bin, "mksquashfs"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "host-tool-missing",
        detail: "mksquashfs",
      });
      yield* fs.remove(path.join(bin, "ssh-keygen"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "host-tool-missing",
        detail: "ssh-keygen",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses per-file paths over the images directory", () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, images, probe } = yield* setup;
      const custom = path.join(baseDir, "custom-rootfs.ext4");
      yield* fs.rename(path.join(images, "rootfs.ext4"), custom);
      assert.deepEqual(yield* probe({ rootfsPath: custom }), { available: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { platform: "darwin", architecture: "arm64" },
    { platform: "win32", architecture: "x64" },
    { platform: "linux", architecture: "arm64" },
  ] as const)("is unsupported on $platform $architecture", ({ platform, architecture }) =>
    Effect.gen(function* () {
      const { probe, kvm } = yield* setup;
      const availability = yield* probe({}, kvm, { platform, architecture });
      assert.deepEqual(availability, { available: false, reason: "unsupported-platform" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
