// @effect-diagnostics nodeBuiltinImport:off - gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CLAUDE_RELEASES, claudeRelease, makeClaudeDrives } from "./claudeDrives.ts";

const HOST_PATH = process.env.PATH ?? "/usr/bin:/bin";
const onPath = (name: string) =>
  HOST_PATH.split(":")
    .map((directory) => NodePath.join(directory, name))
    .find((file) => {
      try {
        NodeFS.accessSync(file, NodeFS.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
const hasSquashfsTools = onPath("mksquashfs") !== undefined && onPath("unsquashfs") !== undefined;

const BINARY = "claude binary\n";
const BINARY_SHA256 = "0601b220a51061d3b72592ddf110faeb5475f5fb2716c7750fc47fa0dfb485be";
const SDK = "0.3.321";

const manifest = (version: string, tested: ReadonlyArray<string>) =>
  JSON.stringify({
    version,
    platforms: { "linux-x64": { checksum: BINARY_SHA256, size: BINARY.length } },
    sdkCompat: { testedWrapperVersions: tested },
  });

const serving = (routes: Readonly<Record<string, string>>) => {
  const requests: Array<string> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request.url);
      const body = routes[request.url];
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(body ?? "not found", { status: body === undefined ? 404 : 200 }),
        ),
      );
    }),
  );
  return { requests, layer };
};

describe("claudeDrives", () => {
  it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))((it) => {
    it.effect("takes a release only when it was tested with this Agent SDK", () =>
      Effect.gen(function* () {
        const http = serving({
          [`${CLAUDE_RELEASES}/2.1.337/manifest.json`]: manifest("2.1.337", ["0.3.320", SDK]),
          [`${CLAUDE_RELEASES}/2.1.300/manifest.json`]: manifest("2.1.300", ["0.3.299"]),
        });

        assert.deepStrictEqual(
          yield* claudeRelease("2.1.337", SDK).pipe(Effect.provide(http.layer)),
          {
            version: "2.1.337",
            sha256: BINARY_SHA256,
          },
        );
        assert.isUndefined(yield* claudeRelease("2.1.300", SDK).pipe(Effect.provide(http.layer)));
        assert.isUndefined(
          yield* claudeRelease("../2.1.337", SDK).pipe(Effect.provide(http.layer)),
        );
        assert.equal(http.requests.length, 2);
      }),
    );

    it.effect.runIf(hasSquashfsTools)(
      "makes a version's drive once, readable by the guest, and sweeps versions not kept",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const directory = path.join(
            yield* fs.makeTempDirectoryScoped({ prefix: "claude-drives-test-" }),
            "claude",
          );
          const http = serving({ [`${CLAUDE_RELEASES}/2.1.337/linux-x64/claude`]: BINARY });
          const drives = yield* makeClaudeDrives({ directory, searchPath: HOST_PATH });
          const claude = { version: "2.1.337", sha256: BINARY_SHA256 };

          const drive = yield* drives.ensure(claude).pipe(Effect.provide(http.layer));
          assert.equal(drive, path.join(directory, "2.1.337.sqfs"));
          assert.equal(yield* drives.ensure(claude).pipe(Effect.provide(http.layer)), drive);
          assert.equal(http.requests.length, 1);
          const listing = yield* spawner.string(ChildProcess.make("unsquashfs", ["-lln", drive]));
          assert.match(listing, /^drwxr-xr-x 0\/0 .* squashfs-root$/mu);
          assert.match(listing, /^-rwxr-xr-x 0\/0 .* squashfs-root\/claude$/mu);

          yield* fs.writeFileString(path.join(directory, "2.1.330.sqfs"), "older\n");
          yield* drives.sweep(new Set(["2.1.337"]));
          assert.deepStrictEqual(yield* drives.versions, ["2.1.337"]);
        }).pipe(Effect.scoped),
    );

    it.effect("leaves no drive when the download doesn't match the release", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "claude-drives-test-" });
        const http = serving({ [`${CLAUDE_RELEASES}/2.1.337/linux-x64/claude`]: "tampered\n" });
        const drives = yield* makeClaudeDrives({ directory, searchPath: HOST_PATH });

        const error = yield* Effect.flip(
          drives
            .ensure({ version: "2.1.337", sha256: BINARY_SHA256 })
            .pipe(Effect.provide(http.layer)),
        );
        assert.equal(error.step, "download");
        assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
      }).pipe(Effect.scoped),
    );
  });
});
