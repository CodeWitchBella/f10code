import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect } from "vite-plus/test";

import { followsNightlySuite, installedReleaseTrack, saveReleaseTrack } from "./releaseTrack.ts";

it.each([
  ["Types: deb\nURIs: https://dl.f10code.app/apt\nSuites: nightly\nComponents: main\n", true],
  ["Types: deb\nURIs: https://dl.f10code.app/apt\nSuites: stable\nComponents: main\n", false],
  ["Enabled: no\nTypes: deb\nURIs: https://dl.f10code.app/apt\nSuites: nightly\n", false],
  // Another repository's nightly suite beside F10 Code's stable one.
  [
    "URIs: https://example.com/apt\nSuites: nightly\n\nURIs: https://dl.f10code.app/apt\nSuites: stable\n",
    false,
  ],
  ["deb [signed-by=/k.gpg] https://dl.f10code.app/apt nightly main\n", true],
  ["# deb https://dl.f10code.app/apt nightly main\n", false],
])("reads the track from apt source %j", (source, nightly) => {
  expect(followsNightlySuite(source)).toBe(nightly);
});

it.layer(NodeServices.layer)("installed release track", (it) => {
  it.effect("follows the saved track, and Stable without one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-release-track-" });
      assert.equal(yield* installedReleaseTrack(baseDir), "latest");
      yield* saveReleaseTrack(baseDir, "nightly");
      assert.equal(yield* installedReleaseTrack(baseDir), "nightly");
    }),
  );
});
