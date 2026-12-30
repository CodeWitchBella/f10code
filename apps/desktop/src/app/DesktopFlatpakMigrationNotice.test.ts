import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopFlatpakMigrationNotice from "./DesktopFlatpakMigrationNotice.ts";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "f10-flatpak-notice-" });
  const userData = path.join(root, "config", "f10code");
  const stateDir = path.join(root, "data", "f10", "userdata");
  const environment = (serverInFlatpakSandbox: boolean) =>
    ({
      stateDir,
      mainPrivateDir: userData,
      serverInFlatpakSandbox,
    }) as unknown as DesktopEnvironment.DesktopEnvironment["Service"];
  const isDue = (serverInFlatpakSandbox: boolean) =>
    DesktopFlatpakMigrationNotice.isDue(userData).pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environment(serverInFlatpakSandbox),
      ),
    );
  const shown: Array<Electron.MessageBoxOptions> = [];
  const show = DesktopFlatpakMigrationNotice.show().pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment(true)),
    Effect.provideService(ElectronDialog.ElectronDialog, {
      showMessageBox: (options: Electron.MessageBoxOptions) =>
        Effect.sync(() => {
          shown.push(options);
          return { response: 0, checkboxChecked: false };
        }),
    } as unknown as ElectronDialog.ElectronDialog["Service"]),
  );
  const writeWindowData = Effect.gen(function* () {
    yield* fs.makeDirectory(userData, { recursive: true });
    yield* fs.writeFileString(path.join(userData, "Local State"), "{}");
  });
  return { isDue, show, shown, writeWindowData };
});

it.effect("tells an install updated from the host-server Flatpak once what didn't carry over", () =>
  Effect.gen(function* () {
    const { isDue, show, shown, writeWindowData } = yield* setup;
    yield* writeWindowData;

    assert.isFalse(yield* isDue(false), "an unsandboxed server keeps ~/.f10");
    assert.isTrue(yield* isDue(true));
    yield* show;
    assert.equal(shown.length, 1);
    assert.include(shown[0]?.detail ?? "", "~/.f10");
    assert.include(shown[0]?.detail ?? "", "Sign in to Claude again");
    assert.include(shown[0]?.detail ?? "", "f10code-server");
    assert.isFalse(yield* isDue(true));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never shows it on an install that started sandboxed", () =>
  Effect.gen(function* () {
    const { isDue, writeWindowData } = yield* setup;
    assert.isFalse(yield* isDue(true));
    // A later start finds the first start's window data, but the first start already decided.
    yield* writeWindowData;
    assert.isFalse(yield* isDue(true));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
