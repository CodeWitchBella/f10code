import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { DOWNLOAD_STALL_TIMEOUT, ensurePinnedFile } from "./pinnedFile.ts";

const KERNEL = "kernel image v1\n";
const KERNEL_SHA256 = "fa082f4d0b4a6a8b7b335f103f6d09238d9b360af58d3996d3ca834198a6cf19";
const TAMPERED = "tampered\n";
const TAMPERED_SHA256 = "92e78d0b032962f47792a9fa95fd981ef63e1e3ef074d536d6304c75eddbe29f";
const kernelPin = { url: "https://example.test/vmlinux", sha256: KERNEL_SHA256, mode: 0o644 };
const quiet = () => Effect.void;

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
  return yield* fs.makeTempDirectoryScoped({ prefix: "pinned-file-test-" });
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
        yield* fs.writeFileString(target, KERNEL, { mode: 0o600 });
        const http = serving(KERNEL);

        const result = yield* ensurePinnedFile(target, kernelPin, quiet).pipe(
          Effect.provide(http.layer),
        );

        assert.equal(result, "verified");
        assert.deepStrictEqual(http.requests, []);
        assert.equal((yield* fs.stat(target)).mode & 0o777, 0o644);
      }),
    );

    it.effect("leaves the mode of a symlinked file that matches the pin alone", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // Stands in for a read-only /nix/store file, whose mode can't be changed.
        const store = path.join(dir, "store-vmlinux");
        yield* fs.writeFileString(store, KERNEL, { mode: 0o444 });
        const target = path.join(dir, "vmlinux");
        yield* fs.symlink(store, target);

        const result = yield* ensurePinnedFile(target, kernelPin, quiet).pipe(
          Effect.provide(serving(KERNEL).layer),
        );

        assert.equal(result, "verified");
        assert.equal((yield* fs.stat(store)).mode & 0o777, 0o444);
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

        assert.equal(error._tag, "PinnedFileChecksumError");
        assert.include(error.message, KERNEL_SHA256);
        assert.include(error.message, TAMPERED_SHA256);
        assert.deepStrictEqual(yield* fs.readDirectory(dir), []);
      }),
    );

    it.effect("abandons a download that grows past its pinned size", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;

        const error = yield* ensurePinnedFile(
          path.join(dir, "vmlinux"),
          { ...kernelPin, size: KERNEL.length - 1 },
          quiet,
        ).pipe(Effect.provide(serving(KERNEL).layer), Effect.flip);

        assert.deepInclude(error, { _tag: "PinnedFileDownloadError", detail: "too_large" });
        assert.deepStrictEqual(yield* fs.readDirectory(dir), []);
      }),
    );

    it.effect("abandons a download that stops sending", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const reading = yield* Deferred.make<void>();
        // A body that is read but never sends: highWaterMark 0 so `pull` marks the first read.
        const body = new ReadableStream(
          { pull: () => void Deferred.doneUnsafe(reading, Effect.void) },
          { highWaterMark: 0 },
        );
        const silent = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body))),
          ),
        );

        const fiber = yield* ensurePinnedFile(path.join(dir, "vmlinux"), kernelPin, quiet).pipe(
          Effect.provide(silent),
          Effect.flip,
          Effect.forkChild,
        );
        yield* Deferred.await(reading);
        yield* TestClock.adjust(DOWNLOAD_STALL_TIMEOUT);
        const error = yield* Fiber.join(fiber);

        assert.deepInclude(error, { _tag: "PinnedFileDownloadError", detail: "stalled" });
        assert.deepStrictEqual(yield* fs.readDirectory(dir), []);
      }),
    );
  });
});
