import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type buildGuestImage,
  guestImageInputs,
  guestImageSources,
  VmImageCommandError,
} from "@t3tools/vm-firecracker/image";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import { FetchHttpClient } from "effect/http";

import * as VmImageUpdater from "./VmImageUpdater.ts";

type BuildInput = Parameters<typeof buildGuestImage>[0];

// A T3 home whose default image has current pinned files and a root filesystem built from older
// inputs, and a PATH holding stand-ins for the build tools (`tools` names which).
const staleHome = Effect.fn(function* (tools: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "vm-image-updater-test-" });
  const images = path.join(baseDir, "vm", "images");
  yield* fs.makeDirectory(images, { recursive: true });
  const inputs = yield* guestImageInputs(yield* guestImageSources);
  for (const name of ["firecracker", "vmlinux", "rootfs.ext4"] as const) {
    yield* fs.writeFileString(path.join(images, name), "file\n");
    yield* fs.writeFileString(
      path.join(images, `${name}.inputs`),
      name === "rootfs.ext4" ? "older inputs\n" : inputs[name],
    );
  }
  const bin = path.join(baseDir, "bin");
  yield* fs.makeDirectory(bin);
  for (const tool of tools) {
    yield* fs.writeFileString(path.join(bin, tool), "#!/bin/sh\n");
    yield* fs.chmod(path.join(bin, tool), 0o755);
  }
  return { baseDir, images, bin };
});

// Records each build and lands its files' records once `release` is done.
const fakeBuild = Effect.fn(function* (outcome: "succeed" | "fail") {
  const builds = yield* Ref.make<ReadonlyArray<BuildInput>>([]);
  const release = yield* Deferred.make<void>();
  const build = (input: BuildInput) =>
    Effect.gen(function* () {
      yield* Ref.update(builds, (previous) => [...previous, input]);
      yield* input.output(new TextEncoder().encode("building\n"));
      yield* Deferred.await(release);
      if (outcome === "fail") {
        return yield* new VmImageCommandError({ command: "podman", exitCode: 125 });
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const name of input.files) {
        yield* fs.writeFileString(path.join(input.directory, `${name}.inputs`), input.inputs[name]);
      }
    });
  return { builds, release, build };
});

const layer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto);

const PODMAN_FAILED = "`podman` exited with code 125.";

describe("VmImageUpdater", () => {
  it.layer(layer)((it) => {
    it.effect("rebuilds a stale default image once, in the background, and logs the build", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));
        const changes = yield* updater.subscribeChanges;

        assert.deepEqual(yield* updater.status, { status: "updating" });
        assert.deepEqual(yield* updater.status, { status: "updating" });
        const wait = yield* updater.gate;
        yield* Deferred.succeed(fake.release, undefined);
        yield* wait ?? Effect.die("the start didn't wait for the build");

        const builds = yield* Ref.get(fake.builds);
        assert.equal(builds.length, 1);
        assert.deepEqual(builds[0]?.files, ["rootfs.ext4"]);
        assert.equal(builds[0]?.tools?.podman, path.join(home.bin, "podman"));
        assert.equal(yield* fs.readFileString(path.join(home.images, "build.log")), "building\n");
        assert.equal((yield* changes.pipe(Stream.take(2), Stream.runCollect)).length, 2);
        assert.isUndefined(yield* updater.status);
        assert.isUndefined(yield* updater.gate);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a failure for availability checks, and a VM start retries it", () =>
      Effect.gen(function* () {
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        const fake = yield* fakeBuild("fail");
        yield* Deferred.succeed(fake.release, undefined);
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        const first = yield* updater.gate;
        const error = yield* Effect.flip(first ?? Effect.die("the start didn't wait"));
        assert.equal(
          error.message,
          `Building the VM image failed: ${PODMAN_FAILED} build.log in the images folder has the details.`,
        );
        const failed = { status: "failed", detail: PODMAN_FAILED } as const;
        assert.deepEqual(yield* updater.status, failed);
        assert.deepEqual(yield* updater.status, failed);
        assert.equal((yield* Ref.get(fake.builds)).length, 1);

        const retry = yield* updater.gate;
        yield* Effect.flip(retry ?? Effect.die("the start didn't retry"));
        assert.equal((yield* Ref.get(fake.builds)).length, 2);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a VM start without Podman, and says what is missing", () =>
      Effect.gen(function* () {
        const home = yield* staleHome([]);
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.deepEqual(yield* updater.status, { status: "outdated", detail: "podman" });
        const error = yield* updater.gate.pipe(Effect.asVoid, Effect.flip);
        assert.equal(error.message, "Building the VM image needs podman on this server.");
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect("builds a missing image on a VM start, not on an availability check", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        yield* fs.remove(path.join(home.baseDir, "vm"), { recursive: true });
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.deepEqual(yield* updater.status, { status: "missing" });
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
        const wait = yield* updater.gate;
        assert.deepEqual(yield* updater.status, { status: "building" });
        yield* Deferred.succeed(fake.release, undefined);
        yield* wait ?? Effect.die("the start didn't wait for the build");

        const builds = yield* Ref.get(fake.builds);
        assert.equal(builds.length, 1);
        assert.deepEqual(builds[0]?.files, ["firecracker", "vmlinux", "rootfs.ext4"]);
        assert.equal(yield* fs.readFileString(path.join(home.images, "build.log")), "building\n");
      }).pipe(Effect.scoped),
    );

    it.effect("says what a missing image's build needs", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome([]);
        yield* fs.remove(path.join(home.images, "rootfs.ext4"));
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.deepEqual(yield* updater.status, { status: "missing", detail: "podman" });
        yield* updater.gate.pipe(Effect.asVoid, Effect.flip);
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
      }).pipe(Effect.scoped),
    );
  });
});
