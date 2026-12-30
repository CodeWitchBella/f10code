// oxlint-disable effecttsgo/node-builtin-import -- Plants a pipe and links, which FileSystem can't make.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { importFromServerState } from "./sandboxImport.ts";

const NAME = "client-settings.json";

/** A sandboxed app's two folders, and one start's import of `NAME` between them. */
const makeSandbox = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sandbox-import-" });
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: home,
    platform: "linux",
    processArch: "x64",
    appVersion: "0.0.17",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
    serverInFlatpakSandbox: true,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          XDG_CONFIG_HOME: `${home}/config`,
          XDG_DATA_HOME: `${home}/data`,
        }),
      ),
    ),
  );
  const { stateDir, mainPrivateDir } = yield* DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(layerEnvironment),
  );
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.makeDirectory(mainPrivateDir, { recursive: true });
  return {
    fs,
    old: `${stateDir}/${NAME}`,
    ours: `${mainPrivateDir}/${NAME}`,
    mainPrivateDir,
    start: importFromServerState({
      name: NAME,
      convert: (contents) => Effect.succeed(`kept ${contents}`),
    }).pipe(Effect.provide(layerEnvironment)),
  };
});

describe("importFromServerState", () => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Picks where the test runs, outside Effect.
  it.effect.runIf(NodeOS.platform() === "linux")("neither waits on a pipe nor follows a link", () =>
    Effect.gen(function* () {
      const piped = yield* makeSandbox;
      yield* Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [piped.old]));
      yield* piped.start;
      assert.isFalse(yield* piped.fs.exists(piped.ours));

      const linked = yield* makeSandbox;
      yield* linked.fs.writeFileString(`${linked.mainPrivateDir}/secret`, "secret");
      yield* linked.fs.symlink(`${linked.mainPrivateDir}/secret`, linked.old);
      yield* linked.start;
      assert.isFalse(yield* linked.fs.exists(linked.ours));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a file main already wrote as it is", () =>
    Effect.gen(function* () {
      const { fs, old, ours, start } = yield* makeSandbox;
      yield* fs.writeFileString(old, "old");
      yield* fs.writeFileString(ours, "newer");
      yield* start;
      assert.equal(yield* fs.readFileString(ours), "newer");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tries again on the next start after it could not write", () =>
    Effect.gen(function* () {
      const { fs, old, ours, start } = yield* makeSandbox;
      yield* fs.writeFileString(old, "old");
      // Where the new file is written first.
      const temporary = `${ours}.${NodeProcess.pid}.import.tmp`;
      yield* fs.makeDirectory(temporary);
      yield* start;
      yield* fs.remove(temporary, { recursive: true });
      yield* start;
      assert.equal(yield* fs.readFileString(ours), "kept old");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
