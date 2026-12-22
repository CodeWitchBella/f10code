import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { resolveAppSsh } from "./DesktopSshEnvironment.ts";

describe("DesktopSshEnvironment", () => {
  it.effect("uses the app's own ssh files only when the server runs in the Flatpak sandbox", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();

      const host = yield* resolveAppSsh(baseDir, "/home/u", false);
      assert.deepEqual(host, {});
      assert.isFalse(yield* fs.exists(`${baseDir}/ssh`));

      const flatpak = yield* resolveAppSsh(baseDir, "/home/u", true);
      assert.equal(flatpak.sshDirectory, `${baseDir}/ssh`);
      assert.equal(flatpak.knownHosts, "/home/u/.ssh/known_hosts");
      assert.deepEqual(flatpak.clientArgs, [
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
