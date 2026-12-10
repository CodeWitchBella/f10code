import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildGuestImage,
  downloadRootfs,
  ensurePinnedFile,
  GUEST_IMAGE_FILES,
  guestImageInputs,
  guestImageSources,
  rootfsInputsHash,
  staleGuestImageFiles,
} from "./guestImage.ts";

const KERNEL = "kernel image v1\n";
const KERNEL_SHA256 = "fa082f4d0b4a6a8b7b335f103f6d09238d9b360af58d3996d3ca834198a6cf19";
const TAMPERED = "tampered\n";
const TAMPERED_SHA256 = "92e78d0b032962f47792a9fa95fd981ef63e1e3ef074d536d6304c75eddbe29f";
const FIRECRACKER = "firecracker binary\n";
const FIRECRACKER_SHA256 = "bda7209ed83acd121c1b7d22cc8d344a37fee9c0e55197f21a8f32cac3b5d6a3";
const kernelPin = { url: "https://example.test/vmlinux", sha256: KERNEL_SHA256, mode: 0o644 };
const quiet = () => Effect.void;
const SOURCES = [
  { name: "Containerfile", content: "FROM scratch\n" },
  { name: "fstab", content: "/dev/vdb /mnt/data ext4 defaults 0 0\n" },
];

const serving = (body: string | Uint8Array<ArrayBuffer>) => {
  const requests: Array<string> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request.url);
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
    }),
  );
  return { requests, layer };
};

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "vm-image-test-" });
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("ensurePinnedFile", () => {
  it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))((it) => {
    it.effect("downloads a missing file, verifies it and installs it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const target = path.join(dir, "vmlinux");
        const http = serving(KERNEL);

        const result = yield* ensurePinnedFile(target, kernelPin, quiet).pipe(
          Effect.provide(http.layer),
        );

        assert.equal(result, "downloaded");
        assert.deepStrictEqual(http.requests, ["https://example.test/vmlinux"]);
        assert.equal(yield* fs.readFileString(target), KERNEL);
        assert.equal((yield* fs.stat(target)).mode & 0o777, 0o644);
        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["vmlinux"]);
      }),
    );

    it.effect("skips the download when the installed file already matches the pin", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = path.join(yield* tempDir, "vmlinux");
        yield* fs.writeFileString(target, KERNEL);
        const http = serving(KERNEL);

        const result = yield* ensurePinnedFile(target, kernelPin, quiet).pipe(
          Effect.provide(http.layer),
        );

        assert.equal(result, "verified");
        assert.deepStrictEqual(http.requests, []);
      }),
    );

    it.effect("replaces an installed file that no longer matches the pin", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = path.join(yield* tempDir, "vmlinux");
        yield* fs.writeFileString(target, TAMPERED);
        const http = serving(KERNEL);

        const result = yield* ensurePinnedFile(target, kernelPin, quiet).pipe(
          Effect.provide(http.layer),
        );

        assert.equal(result, "downloaded");
        assert.equal(yield* fs.readFileString(target), KERNEL);
      }),
    );

    it.effect("refuses a download that does not match the pin and leaves nothing behind", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const http = serving(TAMPERED);

        const error = yield* ensurePinnedFile(path.join(dir, "vmlinux"), kernelPin, quiet).pipe(
          Effect.provide(http.layer),
          Effect.flip,
        );

        assert.equal(error._tag, "VmImageChecksumError");
        assert.include(error.message, KERNEL_SHA256);
        assert.include(error.message, TAMPERED_SHA256);
        assert.deepStrictEqual(yield* fs.readDirectory(dir), []);
      }),
    );

    it.effect("installs the pinned member of a verified archive", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const source = yield* tempDir;
        yield* fs.makeDirectory(path.join(source, "release"));
        yield* fs.writeFileString(path.join(source, "release/firecracker"), FIRECRACKER);
        yield* fs.writeFileString(path.join(source, "release/jailer"), "jailer\n");
        const archivePath = path.join(source, "release.tgz");
        yield* spawner.exitCode(
          ChildProcess.make("tar", ["-czf", archivePath, "-C", source, "release"]),
        );
        const archive = yield* fs.readFile(archivePath);
        const digest = yield* Digest.Digest;
        const archiveSha256 = yield* digest.digestHex(Digest.sha256, archive);
        const dir = yield* tempDir;
        const target = path.join(dir, "firecracker");

        const result = yield* ensurePinnedFile(
          target,
          {
            url: "https://example.test/release.tgz",
            sha256: FIRECRACKER_SHA256,
            mode: 0o755,
            archive: { sha256: archiveSha256, member: "release/firecracker" },
          },
          quiet,
        ).pipe(Effect.provide(serving(new Uint8Array(archive)).layer));

        assert.equal(result, "downloaded");
        assert.equal(yield* fs.readFileString(target), FIRECRACKER);
        assert.equal((yield* fs.stat(target)).mode & 0o777, 0o755);
        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["firecracker"]);
      }),
    );

    it.effect("installs the published root filesystem only when it matches its manifest", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const inputs = yield* guestImageInputs(SOURCES);
        const hash = yield* rootfsInputsHash(inputs);
        const rootfs = new TextEncoder().encode("ext4 image\n");
        const sha256 = yield* digest.digestHex(Digest.sha256, rootfs);
        const site = (published: Uint8Array) =>
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const files: Record<string, BodyInit> = {
                [`https://example.test/vm/rootfs/${hash}/manifest.json`]: JSON.stringify({
                  inputsHash: hash,
                  rootfs: { sha256 },
                }),
                [`https://example.test/vm/rootfs/${hash}/rootfs.ext4.zst`]: new Uint8Array(
                  NodeZlib.zstdCompressSync(published),
                ),
              };
              const body = files[request.url];
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(body ?? null, { status: body === undefined ? 404 : 200 }),
                ),
              );
            }),
          );
        const dir = yield* tempDir;
        const target = path.join(dir, "rootfs.ext4");
        const install = (published: Uint8Array, baseUrl = "https://example.test/vm/rootfs") =>
          downloadRootfs(target, inputs, baseUrl, quiet).pipe(Effect.provide(site(published)));

        const tampered = yield* Effect.flip(install(new TextEncoder().encode("tampered\n")));
        assert.equal(tampered._tag, "VmImageChecksumError");
        const missing = yield* Effect.flip(install(rootfs, "https://example.test/elsewhere"));
        assert.equal(
          missing.message,
          `https://example.test/elsewhere/${hash}/manifest.json answered HTTP 404.`,
        );
        assert.deepStrictEqual(yield* fs.readDirectory(dir), []);

        assert.equal(yield* install(rootfs), "downloaded");
        assert.deepStrictEqual(yield* fs.readFile(target), rootfs);
      }),
    );

    it.effect("reads the build context from the package's image folder", () =>
      Effect.gen(function* () {
        const sources = yield* guestImageSources;
        const names = sources.map((source) => source.name);
        assert.deepStrictEqual(names, names.toSorted());
        assert.includeMembers(names, ["Containerfile", "mnt-data.mount"]);
      }),
    );

    it.effect("changes only the root filesystem's inputs with its sources", () =>
      Effect.gen(function* () {
        const inputs = yield* guestImageInputs(SOURCES);
        const edited = yield* guestImageInputs([
          SOURCES[0]!,
          { name: "fstab", content: "/dev/vdb /mnt/data ext4 ro 0 0\n" },
        ]);

        assert.notEqual(edited["rootfs.ext4"], inputs["rootfs.ext4"]);
        assert.equal(edited.vmlinux, inputs.vmlinux);
        assert.equal(edited.firecracker, inputs.firecracker);
      }),
    );

    it.effect("finds files that are missing, unrecorded or made from other inputs", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const inputs = yield* guestImageInputs(SOURCES);
        assert.deepStrictEqual(yield* staleGuestImageFiles(dir, inputs), [...GUEST_IMAGE_FILES]);

        for (const name of GUEST_IMAGE_FILES) {
          yield* fs.writeFileString(path.join(dir, name), "file\n");
        }
        yield* fs.writeFileString(path.join(dir, "firecracker.inputs"), inputs.firecracker);
        yield* fs.writeFileString(path.join(dir, "rootfs.ext4.inputs"), "older inputs\n");

        assert.deepStrictEqual(yield* staleGuestImageFiles(dir, inputs), [
          "vmlinux",
          "rootfs.ext4",
        ]);
      }),
    );

    it.effect("clears the staging folders a killed build left behind", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* fs.makeDirectory(path.join(dir, ".rootfs.ext4-a1b2c3", "context"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(dir, ".vmlinux-d4e5f6"));
        yield* fs.writeFileString(path.join(dir, "rootfs.ext4"), "file\n");

        yield* buildGuestImage({
          directory: dir,
          files: [],
          inputs: yield* guestImageInputs(SOURCES),
          sources: SOURCES,
          rootfs: undefined,
          output: quiet,
        }).pipe(Effect.provide(serving("").layer));

        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["rootfs.ext4"]);
      }),
    );
  });
});
