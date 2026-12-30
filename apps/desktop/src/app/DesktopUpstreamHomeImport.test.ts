import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { offer, planImport } from "./DesktopUpstreamHomeImport.ts";

it("brings the database over last and leaves path-referenced folders in place", () => {
  const home = ["userdata", "worktrees", "scratch", "dev", "vm", "caches", "usage-host-id"];
  const state = ["statev2.sqlite", "statev2.sqlite-wal", "logs", "secrets", "settings.json"];
  assert.deepStrictEqual(planImport("move", home, state), [
    "vm",
    "caches",
    "usage-host-id",
    "userdata/secrets",
    "userdata/settings.json",
    "userdata/statev2.sqlite-wal",
    "userdata/statev2.sqlite",
  ]);
  assert.deepStrictEqual(planImport("copy", home, state).slice(0, 2), [
    "usage-host-id",
    "userdata/secrets",
  ]);
});

it.effect("moves T3 Code's home and keeps managing the worktrees it leaves behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "f10-import-" });
    const upstream = path.join(home, ".t3");
    const fork = path.join(home, ".f10");
    yield* fs.makeDirectory(path.join(upstream, "userdata", "secrets"), { recursive: true });
    yield* fs.makeDirectory(path.join(upstream, "worktrees", "repo", "branch"), {
      recursive: true,
    });
    yield* fs.writeFileString(path.join(upstream, "userdata", "statev2.sqlite"), "database");
    yield* fs.writeFileString(path.join(upstream, "userdata", "settings.json"), '{"a":1}');
    yield* fs.writeFileString(path.join(upstream, "userdata", "secrets", "key.bin"), "key");
    // Startup logging creates the new home's logs before the import runs.
    yield* fs.makeDirectory(path.join(fork, "userdata", "logs"), { recursive: true });

    const outcome = yield* offer().pipe(
      Effect.provideService(ElectronDialog.ElectronDialog, {
        showMessageBox: () => Effect.succeed({ response: 0, checkboxChecked: false }),
        showErrorBox: () => Effect.die("unexpected error box"),
      } as unknown as ElectronDialog.ElectronDialog["Service"]),
      Effect.provideService(ElectronWindow.ElectronWindow, {
        create: () => Effect.die("a move shows no progress window"),
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: false,
        homeDirectory: home,
        baseDir: fork,
        stateDir: path.join(fork, "userdata"),
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    );

    assert.equal(outcome, "relaunch");
    assert.equal(
      yield* fs.readFileString(path.join(fork, "userdata", "statev2.sqlite")),
      "database",
    );
    assert.equal(
      yield* fs.readFileString(path.join(fork, "userdata", "secrets", "key.bin")),
      "key",
    );
    assert.isFalse(yield* fs.exists(path.join(upstream, "userdata", "statev2.sqlite")));
    assert.isTrue(yield* fs.exists(path.join(upstream, "worktrees", "repo", "branch")));
    assert.deepStrictEqual(
      JSON.parse(yield* fs.readFileString(path.join(fork, "userdata", "settings.json"))),
      { a: 1, previousWorktreesDirectories: [path.join(upstream, "worktrees")] },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
