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

import { ensurePinnedFile } from "./vm-image.ts";

const KERNEL = "kernel image v1\n";
const KERNEL_SHA256 = "fa082f4d0b4a6a8b7b335f103f6d09238d9b360af58d3996d3ca834198a6cf19";
const TAMPERED = "tampered\n";
const TAMPERED_SHA256 = "92e78d0b032962f47792a9fa95fd981ef63e1e3ef074d536d6304c75eddbe29f";
const FIRECRACKER = "firecracker binary\n";
const FIRECRACKER_SHA256 = "bda7209ed83acd121c1b7d22cc8d344a37fee9c0e55197f21a8f32cac3b5d6a3";
const kernelPin = { url: "https://example.test/vmlinux", sha256: KERNEL_SHA256, mode: 0o644 };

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
  it.layer(NodeServices.layer)((it) => {
    it.effect("downloads a missing file, verifies it and installs it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const target = path.join(dir, "vmlinux");
        const http = serving(KERNEL);

        const result = yield* ensurePinnedFile(target, kernelPin).pipe(Effect.provide(http.layer));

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

        const result = yield* ensurePinnedFile(target, kernelPin).pipe(Effect.provide(http.layer));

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

        const result = yield* ensurePinnedFile(target, kernelPin).pipe(Effect.provide(http.layer));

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

        const error = yield* ensurePinnedFile(path.join(dir, "vmlinux"), kernelPin).pipe(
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
        const archiveSha256 = yield* Effect.gen(function* () {
          const digest = yield* Digest.Digest;
          return yield* digest.digestHex(Digest.sha256, archive);
        }).pipe(Effect.provide(Digest.layerWebCrypto));
        const dir = yield* tempDir;
        const target = path.join(dir, "firecracker");

        const result = yield* ensurePinnedFile(target, {
          url: "https://example.test/release.tgz",
          sha256: FIRECRACKER_SHA256,
          mode: 0o755,
          archive: { sha256: archiveSha256, member: "release/firecracker" },
        }).pipe(Effect.provide(serving(new Uint8Array(archive)).layer));

        assert.equal(result, "downloaded");
        assert.equal(yield* fs.readFileString(target), FIRECRACKER);
        assert.equal((yield* fs.stat(target)).mode & 0o777, 0o755);
        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["firecracker"]);
      }),
    );
  });
});
