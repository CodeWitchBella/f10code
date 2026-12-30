import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type buildGuestImage,
  currentImageDirectory,
  GUEST_IMAGE_FILES,
  VmImageDownloadError,
} from "@t3tools/vm-firecracker/image";
import { VmHostFilesSource } from "@t3tools/host-files/manifest";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as VmImageUpdater from "./VmImageUpdater.ts";

type BuildInput = Parameters<typeof buildGuestImage>[0];

// A T3 home with only an earlier version's image, in its own folder.
const staleHome = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "vm-image-updater-test-" });
  const earlier = path.join(baseDir, "vm", "images", "0".repeat(64));
  yield* fs.makeDirectory(earlier, { recursive: true });
  for (const name of GUEST_IMAGE_FILES) {
    yield* fs.writeFileString(path.join(earlier, name), "file\n");
    yield* fs.writeFileString(path.join(earlier, `${name}.inputs`), "older inputs\n");
  }
  return { baseDir, earlier, images: yield* currentImageDirectory(baseDir) };
});

// Records each build and lands its files once `release` is done.
const fakeBuild = Effect.fn(function* (outcome: "succeed" | "fail") {
  const builds = yield* Ref.make<ReadonlyArray<BuildInput>>([]);
  const release = yield* Deferred.make<void>();
  const build = (input: BuildInput) =>
    Effect.gen(function* () {
      yield* Ref.update(builds, (previous) => [...previous, input]);
      yield* input.output(new TextEncoder().encode("building\n"));
      yield* Deferred.await(release);
      if (outcome === "fail") {
        return yield* new VmImageDownloadError({ url: ROOTFS_URL, detail: "answered HTTP 404" });
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const name of input.files) {
        yield* fs.writeFileString(path.join(input.directory, name), "file\n");
        yield* fs.writeFileString(
          path.join(input.directory, `${name}.inputs`),
          input.inputs[name] ?? "",
        );
      }
    });
  return { builds, release, build };
});

const hostFile = { sha256: "0".repeat(64), size: 1 };
const layer = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  Digest.layerWebCrypto,
  Layer.succeed(
    VmHostFilesSource,
    Effect.succeed({
      firecracker: hostFile,
      "f10-vm-launch": hostFile,
      bwrap: hostFile,
      vmlinux: hostFile,
    }),
  ),
);

const ROOTFS_BASE_URL = "https://example.test/vm/rootfs";
const ROOTFS_URL = `${ROOTFS_BASE_URL}/0123/rootfs.ext4.zst`;
const ROOTFS = { inputsHash: "0123", sha256: "0".repeat(64), size: 1, downloadSize: 1 };
const DOWNLOAD_FAILED = `${ROOTFS_URL} answered HTTP 404.`;

describe("VmImageUpdater", () => {
  it.layer(layer)((it) => {
    it.effect("downloads a new version's image once, in the background, into its own folder", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome();
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          rootfs: ROOTFS,
          rootfsBaseUrl: ROOTFS_BASE_URL,
          build: fake.build,
        });
        const changes = yield* updater.subscribeChanges;

        assert.deepEqual(yield* updater.status, { status: "updating" });
        assert.deepEqual(yield* updater.status, { status: "updating" });
        const wait = yield* updater.gate;
        yield* Deferred.succeed(fake.release, undefined);
        yield* wait ?? Effect.die("the start didn't wait for the build");

        const builds = yield* Ref.get(fake.builds);
        assert.equal(builds.length, 1);
        assert.equal(builds[0]?.directory, home.images);
        assert.deepEqual(builds[0]?.files, [...GUEST_IMAGE_FILES]);
        assert.deepEqual(builds[0]?.rootfs, {
          download: ROOTFS,
          baseUrl: ROOTFS_BASE_URL,
        });
        assert.equal(yield* fs.readFileString(path.join(home.images, "build.log")), "building\n");
        // The earlier version's image stays for its servers.
        assert.equal(yield* fs.readFileString(path.join(home.earlier, "rootfs.ext4")), "file\n");
        assert.equal((yield* changes.pipe(Stream.take(2), Stream.runCollect)).length, 2);
        assert.isUndefined(yield* updater.status);
        assert.isUndefined(yield* updater.gate);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a failure for availability checks, and a VM start retries it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* staleHome();
        const fake = yield* fakeBuild("fail");
        yield* Deferred.succeed(fake.release, undefined);
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          rootfs: ROOTFS,
          rootfsBaseUrl: ROOTFS_BASE_URL,
          build: fake.build,
        });

        const first = yield* updater.gate;
        const error = yield* Effect.flip(first ?? Effect.die("the start didn't wait"));
        assert.equal(
          error.message,
          `Downloading the VM image failed: ${DOWNLOAD_FAILED} ${path.join(home.images, "build.log")} has the details.`,
        );
        const failed = {
          status: "failed",
          detail: DOWNLOAD_FAILED,
          log: path.join(home.images, "build.log"),
        } as const;
        assert.deepEqual(yield* updater.status, failed);
        assert.deepEqual(yield* updater.status, failed);
        assert.equal((yield* Ref.get(fake.builds)).length, 1);

        const retry = yield* updater.gate;
        yield* Effect.flip(retry ?? Effect.die("the start didn't retry"));
        assert.equal((yield* Ref.get(fake.builds)).length, 2);
      }).pipe(Effect.scoped),
    );

    it.effect("in sandbox mode downloads only the kernel and root filesystem", () =>
      Effect.gen(function* () {
        const home = yield* staleHome();
        const fake = yield* fakeBuild("succeed");
        // The Flatpak ships the launcher, bwrap and Firecracker, which the host VM broker runs.
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          rootfs: ROOTFS,
          rootfsBaseUrl: ROOTFS_BASE_URL,
          build: fake.build,
        }).pipe(Effect.provideService(SandboxMode, true));

        const wait = yield* updater.gate;
        yield* Deferred.succeed(fake.release, undefined);
        yield* wait ?? Effect.die("the start didn't wait for the build");

        const builds = yield* Ref.get(fake.builds);
        assert.deepEqual(builds[0]?.files, ["vmlinux", "rootfs.ext4"]);
        assert.isUndefined(yield* updater.status);
        assert.isUndefined(yield* updater.gate);
      }).pipe(Effect.scoped),
    );

    it.effect("builds a missing image on a VM start, not on an availability check", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* staleHome();
        yield* fs.remove(path.join(home.baseDir, "vm"), { recursive: true });
        const fake = yield* fakeBuild("succeed");
        const updater = yield* VmImageUpdater.make({
          baseDir: home.baseDir,
          rootfs: ROOTFS,
          rootfsBaseUrl: ROOTFS_BASE_URL,
          build: fake.build,
        });

        assert.deepEqual(yield* updater.status, { status: "missing" });
        assert.equal((yield* Ref.get(fake.builds)).length, 0);
        const wait = yield* updater.gate;
        assert.deepEqual(yield* updater.status, { status: "building" });
        yield* Deferred.succeed(fake.release, undefined);
        yield* wait ?? Effect.die("the start didn't wait for the build");

        const builds = yield* Ref.get(fake.builds);
        assert.equal(builds.length, 1);
        assert.deepEqual(builds[0]?.files, [...GUEST_IMAGE_FILES]);
        assert.equal(yield* fs.readFileString(path.join(home.images, "build.log")), "building\n");
      }).pipe(Effect.scoped),
    );
  });
});
