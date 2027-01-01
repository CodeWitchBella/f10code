// oxlint-disable effecttsgo/node-builtin-import -- gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CLAUDE_RELEASES,
  ClaudeReleaseVerifier,
  claudeRelease,
  makeClaudeDrives,
  GUEST_CLAUDE_PLATFORM,
} from "./claudeDrives.ts";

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
    platforms: {
      "linux-x64": { checksum: BINARY_SHA256, size: BINARY.length },
      "linux-arm64": { checksum: BINARY_SHA256, size: BINARY.length },
    },
    sdkCompat: { testedWrapperVersions: tested },
  });

// Stands in for Anthropic's key, which only signs real releases.
const sign = (manifest: string) => `signed ${manifest}`;
const verifier = Layer.succeed(
  ClaudeReleaseVerifier,
  (manifest, signature) => signature === sign(new TextDecoder().decode(manifest)),
);
const release = (version: string, tested: ReadonlyArray<string>) => {
  const body = manifest(version, tested);
  return {
    [`${CLAUDE_RELEASES}/${version}/manifest.json`]: body,
    [`${CLAUDE_RELEASES}/${version}/manifest.json.sig`]: sign(body),
  };
};

const serving = (routes: Readonly<Record<string, string>>) => {
  const requests: Array<string> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request.url);
      const body = routes[request.url];
      const status = request.url.endsWith("2.1.339/manifest.json.sig")
        ? 503
        : body === undefined
          ? 404
          : 200;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(body ?? "unavailable", { status })),
      );
    }),
  );
  return { requests, layer };
};

describe("claudeDrives", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto, verifier))((it) => {
    it.effect("takes a release only when it was tested with this Agent SDK", () =>
      Effect.gen(function* () {
        const http = serving({
          ...release("2.1.337", ["0.3.320", SDK]),
          ...release("2.1.300", ["0.3.299"]),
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
        // Anthropic signs releases from 2.1.89 on; earlier ones are left to the SDK's pin.
        assert.isUndefined(yield* claudeRelease("2.1.88", SDK).pipe(Effect.provide(http.layer)));
        assert.equal(http.requests.length, 4);
      }),
    );

    it.effect("refuses a release whose manifest isn't signed as served", () =>
      Effect.gen(function* () {
        const http = serving({
          ...release("2.1.337", [SDK]),
          [`${CLAUDE_RELEASES}/2.1.337/manifest.json`]: manifest("2.1.337", [SDK, "tampered"]),
          [`${CLAUDE_RELEASES}/2.1.338/manifest.json`]: manifest("2.1.338", [SDK]),
          [`${CLAUDE_RELEASES}/2.1.339/manifest.json`]: manifest("2.1.339", [SDK]),
        });
        const step = (version: string) =>
          Effect.flip(claudeRelease(version, SDK).pipe(Effect.provide(http.layer))).pipe(
            Effect.map((error) => error.step),
          );

        assert.equal(yield* step("2.1.337"), "signature");
        assert.equal(yield* step("2.1.338"), "signature");
        // 2.1.339's signature answers 503: an outage, not a missing signature.
        assert.equal(yield* step("2.1.339"), "release");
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
          const http = serving({
            [`${CLAUDE_RELEASES}/2.1.337/${GUEST_CLAUDE_PLATFORM}/claude`]: BINARY,
          });
          const drives = yield* makeClaudeDrives({ directory, searchPath: HOST_PATH });
          const claude = { version: "2.1.337", sha256: BINARY_SHA256 };

          const drive = yield* drives.ensure(claude).pipe(Effect.provide(http.layer));
          assert.equal(drive, path.join(directory, "2.1.337.verified.sqfs"));
          assert.equal(yield* drives.ensure(claude).pipe(Effect.provide(http.layer)), drive);
          assert.equal(http.requests.length, 1);
          const listing = yield* spawner.string(ChildProcess.make("unsquashfs", ["-lln", drive]));
          assert.match(listing, /^drwxr-xr-x 0\/0 .* squashfs-root$/mu);
          assert.match(listing, /^-rwxr-xr-x 0\/0 .* squashfs-root\/claude$/mu);

          yield* fs.writeFileString(path.join(directory, "2.1.330.verified.sqfs"), "older\n");
          // Made before releases' signatures were checked.
          yield* fs.writeFileString(path.join(directory, "2.1.337.sqfs"), "unchecked\n");
          yield* drives.sweep(new Set(["2.1.337"]));
          assert.deepStrictEqual(yield* drives.versions, ["2.1.337"]);
          assert.deepStrictEqual(yield* fs.readDirectory(directory), ["2.1.337.verified.sqfs"]);
        }).pipe(Effect.scoped),
    );

    it.effect.runIf(hasSquashfsTools)("says whether a drive is made while it is downloaded", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "claude-drives-test-" });
        const drives = yield* makeClaudeDrives({ directory, searchPath: HOST_PATH });
        const asked = yield* Deferred.make<void>();
        yield* drives.ensure({ version: "2.1.337", sha256: BINARY_SHA256 }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(asked);
        assert.isFalse(yield* drives.isMade("2.1.337"));
      }).pipe(Effect.scoped),
    );

    it.effect("leaves no drive when the download doesn't match the release", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "claude-drives-test-" });
        const http = serving({
          [`${CLAUDE_RELEASES}/2.1.337/${GUEST_CLAUDE_PLATFORM}/claude`]: "tampered\n",
        });
        const drives = yield* makeClaudeDrives({ directory, searchPath: HOST_PATH });

        const error = yield* Effect.flip(
          drives
            .ensure({ version: "2.1.337", sha256: BINARY_SHA256 })
            .pipe(Effect.provide(http.layer)),
        );
        assert.equal(error.step, "checksum");
        assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
      }).pipe(Effect.scoped),
    );
  });
});
