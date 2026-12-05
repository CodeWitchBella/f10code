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
  ensurePinnedFile,
  GUEST_IMAGE_FILES,
  guestImageInputs,
  guestImageSources,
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
const CLAUDE = { version: "2.1.0", sha256: "c".repeat(64) };
const SOURCES = [
  { name: "Containerfile", content: "FROM scratch\n" },
  { name: "t3-init", content: "#!/bin/sh\n" },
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

    it.effect("reads the build context from the package's image folder", () =>
      Effect.gen(function* () {
        const sources = yield* guestImageSources;
        const names = sources.map((source) => source.name);
        assert.deepStrictEqual(names, names.toSorted());
        assert.includeMembers(names, ["Containerfile", "t3-init"]);
      }),
    );

    it.effect("changes only the root filesystem's inputs with its sources or Claude", () =>
      Effect.gen(function* () {
        const inputs = yield* guestImageInputs({ sources: SOURCES, claude: CLAUDE });
        const edited = yield* guestImageInputs({
          sources: [SOURCES[0]!, { name: "t3-init", content: "#!/bin/sh\nexit 1\n" }],
          claude: CLAUDE,
        });
        const newClaude = yield* guestImageInputs({
          sources: SOURCES,
          claude: { ...CLAUDE, version: "2.1.1" },
        });

        assert.notEqual(edited["rootfs.ext4"], inputs["rootfs.ext4"]);
        assert.notEqual(newClaude["rootfs.ext4"], inputs["rootfs.ext4"]);
        assert.equal(edited.vmlinux, inputs.vmlinux);
        assert.equal(newClaude.firecracker, inputs.firecracker);
      }),
    );

    it.effect("finds files that are missing, unrecorded or made from other inputs", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const inputs = yield* guestImageInputs({ sources: SOURCES, claude: CLAUDE });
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
          inputs: yield* guestImageInputs({ sources: SOURCES, claude: CLAUDE }),
          sources: SOURCES,
          claude: CLAUDE,
          tools: undefined,
          output: quiet,
        }).pipe(Effect.provide(serving("").layer));

        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["rootfs.ext4"]);
      }),
    );
  });
});
