import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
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
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { FetchHttpClient } from "effect/http";

import { GUEST_CLAUDE } from "./guestClaude.ts";
import * as VmImageUpdater from "./VmImageUpdater.ts";

const VM = DEFAULT_SERVER_SETTINGS.vm;
type BuildInput = Parameters<typeof buildGuestImage>[0];

// A T3 home whose default image has current pinned files and a root filesystem built from older
// inputs, and a PATH holding stand-ins for the build tools (`tools` names which).
const staleHome = Effect.fn(function* (tools: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "vm-image-updater-test-" });
  const images = path.join(baseDir, "vm", "images");
  yield* fs.makeDirectory(images, { recursive: true });
  const inputs = yield* guestImageInputs({
    sources: yield* guestImageSources,
    claude: GUEST_CLAUDE,
  });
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

describe("VmImageUpdater", () => {
  it.layer(layer)((it) => {
    it.effect("rebuilds a stale default image once, in the background, and logs the build", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        const fake = yield* fakeBuild("succeed");
        const settled = yield* Queue.unbounded<void>();
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          onSettled: Queue.offer(settled, undefined),
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.deepEqual(yield* updater.check(VM), { status: "updating" });
        assert.deepEqual(yield* updater.check(VM), { status: "updating" });
        yield* Deferred.succeed(fake.release, undefined);
        yield* Queue.take(settled);

        const builds = yield* Ref.get(fake.builds);
        assert.equal(builds.length, 1);
        assert.deepEqual(builds[0]?.files, ["rootfs.ext4"]);
        assert.equal(builds[0]?.tools?.podman, path.join(home.bin, "podman"));
        assert.equal(yield* fs.readFileString(path.join(home.images, "build.log")), "building\n");
        assert.isUndefined(yield* updater.check(VM));
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a failure until the server restarts", () =>
      Effect.gen(function* () {
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        const fake = yield* fakeBuild("fail");
        const settled = yield* Queue.unbounded<void>();
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          onSettled: Queue.offer(settled, undefined),
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        yield* updater.check(VM);
        yield* Deferred.succeed(fake.release, undefined);
        yield* Queue.take(settled);

        const failed = { status: "failed", detail: "`podman` exited with code 125." } as const;
        assert.deepEqual(yield* updater.check(VM), failed);
        assert.deepEqual(yield* updater.check(VM), failed);
        assert.equal((yield* Ref.get(fake.builds)).length, 1);
      }).pipe(Effect.scoped),
    );

    it.effect("says what is missing instead of building without Podman", () =>
      Effect.gen(function* () {
        const home = yield* staleHome([]);
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          onSettled: Effect.void,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.deepEqual(yield* updater.check(VM), { status: "outdated", detail: "podman" });
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves images the user points at, and a missing image, to the user", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome(["podman", "mkfs.ext4", "resize2fs"]);
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          onSettled: Effect.void,
          build: fake.build,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: home.bin }));

        assert.isUndefined(yield* updater.check({ ...VM, imagesDirectory: home.images }));
        assert.isUndefined(
          yield* updater.check({ ...VM, rootfsPath: path.join(home.images, "rootfs.ext4") }),
        );
        yield* fs.remove(path.join(home.images, "rootfs.ext4"));
        assert.isUndefined(yield* updater.check(VM));
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
      }).pipe(Effect.scoped),
    );
  });
});
