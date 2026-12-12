import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { FLATPAK_INFO_PATH } from "../app/DesktopFlatpak.ts";

import { resolveClientArgs } from "./DesktopSshEnvironment.ts";

describe("DesktopSshEnvironment", () => {
  it.effect("uses the app's own ssh files only when the Flatpak's server runs in the sandbox", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();

      const host = yield* resolveClientArgs(baseDir).pipe(
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(host, []);
      assert.isFalse(yield* fs.exists(`${baseDir}/ssh`));

      // Today's host-server Flatpak keeps the user's ~/.ssh.
      const hostServer = yield* resolveClientArgs(baseDir).pipe(
        Effect.provideService(HostProcess.Environment, { FLATPAK_ID: "app.f10code.F10Code" }),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            readFileString: (path, encoding) =>
              path === FLATPAK_INFO_PATH
                ? Effect.succeed(
                    "[Instance]\napp-path=/app\n[Session Bus Policy]\norg.freedesktop.Flatpak=talk\n",
                  )
                : fs.readFileString(path, encoding),
          }),
        ),
      );
      assert.deepEqual(hostServer, []);

      // No readable /.flatpak-info here, which counts as sandboxed.
      const flatpak = yield* resolveClientArgs(baseDir).pipe(
        Effect.provideService(HostProcess.Environment, { FLATPAK_ID: "app.f10code.F10Code" }),
      );
      assert.deepEqual(flatpak, [
        "-F",
        `${baseDir}/ssh/config`,
        "-o",
        `IdentityFile="${baseDir}/ssh/id_ed25519"`,
        "-o",
        `UserKnownHostsFile="${baseDir}/ssh/known_hosts"`,
      ]);
      // ssh refuses to start when `-F` names a missing file.
      assert.isTrue(yield* fs.exists(`${baseDir}/ssh/config`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
