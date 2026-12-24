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

import {
  buildGuestImage,
  downloadRootfs,
  GUEST_IMAGE_FILES,
  guestImageInputs,
  guestImageSources,
  publishedRootfs,
  rootfsInputsHash,
  staleGuestImageFiles,
} from "./guestImage.ts";
import { TEST_VM_HOST_FILES } from "@t3tools/host-files/testing";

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

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("guestImage", () => {
  it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))((it) => {
    it.effect("installs the published root filesystem only when it matches its manifest", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const inputs = yield* guestImageInputs(SOURCES, TEST_VM_HOST_FILES);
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
                  compressed: { size: NodeZlib.zstdCompressSync(published).length },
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
          publishedRootfs(inputs, baseUrl, quiet).pipe(
            Effect.flatMap((found) => downloadRootfs(target, found, quiet)),
            Effect.provide(site(published)),
          );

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
        const inputs = yield* guestImageInputs(SOURCES, TEST_VM_HOST_FILES);
        const edited = yield* guestImageInputs(
          [SOURCES[0]!, { name: "fstab", content: "/dev/vdb /mnt/data ext4 ro 0 0\n" }],
          TEST_VM_HOST_FILES,
        );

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
        const inputs = yield* guestImageInputs(SOURCES, TEST_VM_HOST_FILES);
        assert.deepStrictEqual(yield* staleGuestImageFiles(dir, inputs), [...GUEST_IMAGE_FILES]);

        for (const name of GUEST_IMAGE_FILES) {
          yield* fs.writeFileString(path.join(dir, name), "file\n");
        }
        yield* fs.writeFileString(path.join(dir, "firecracker.inputs"), inputs.firecracker);
        yield* fs.writeFileString(path.join(dir, "rootfs.ext4.inputs"), "older inputs\n");

        assert.deepStrictEqual(yield* staleGuestImageFiles(dir, inputs), [
          "f10-vm-launch",
          "bwrap",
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
          inputs: yield* guestImageInputs(SOURCES, TEST_VM_HOST_FILES),
          sources: SOURCES,
          rootfs: undefined,
          output: quiet,
        }).pipe(Effect.provide(serving("").layer));

        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["rootfs.ext4"]);
      }),
    );
  });
});
