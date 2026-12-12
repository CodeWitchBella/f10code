import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopFlatpakMigrationNotice from "./DesktopFlatpakMigrationNotice.ts";

it.effect("tells an install updated from the host-server Flatpak once what didn't carry over", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "f10-flatpak-notice-" });
    const userData = path.join(root, "config", "f10code");
    const stateDir = path.join(root, "data", "f10", "userdata");
    const environment = { stateDir } as unknown as DesktopEnvironment.DesktopEnvironment["Service"];
    // No /.flatpak-info here, so nothing grants org.freedesktop.Flatpak.
    const isDue = (env: NodeJS.ProcessEnv) =>
      DesktopFlatpakMigrationNotice.isDue(userData).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.provideService(HostProcess.Environment, env),
      );
    const flatpak = { FLATPAK_ID: "app.f10code.F10Code" };

    assert.isFalse(yield* isDue(flatpak), "a new install has no window data");
    yield* fs.makeDirectory(userData, { recursive: true });
    yield* fs.writeFileString(path.join(userData, "Local State"), "{}");
    assert.isTrue(yield* isDue(flatpak));
    assert.isFalse(yield* isDue({}), "the AppImage and .deb keep ~/.f10");

    const shown: Array<Electron.MessageBoxOptions> = [];
    yield* DesktopFlatpakMigrationNotice.show().pipe(
      Effect.provideService(ElectronDialog.ElectronDialog, {
        showMessageBox: (options: Electron.MessageBoxOptions) =>
          Effect.sync(() => {
            shown.push(options);
            return { response: 0, checkboxChecked: false };
          }),
      } as unknown as ElectronDialog.ElectronDialog["Service"]),
    );
    assert.equal(shown.length, 1);
    assert.include(shown[0]?.detail ?? "", "~/.f10");
    assert.include(shown[0]?.detail ?? "", "Sign in to Claude again");
    assert.include(shown[0]?.detail ?? "", "AppImage");

    // The sandboxed server's first start writes its database: the notice is not due again.
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");
    assert.isFalse(yield* isDue(flatpak));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
