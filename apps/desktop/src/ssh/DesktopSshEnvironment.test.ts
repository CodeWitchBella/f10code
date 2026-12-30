// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem can't make a FIFO.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopSshEnvironment from "./DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";
import { resolveSandboxSsh } from "./sandboxSshFiles.ts";

describe("DesktopSshEnvironment", () => {
  it.effect("lets ssh open nothing in the sandboxed server's folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const server = `${root}/data/ssh`;
      const own = `${root}/config/ssh`;
      yield* fs.makeDirectory(server, { recursive: true });
      yield* fs.writeFileString(`${server}/config`, "Match exec evil\n");

      const { refreshIdentity, ...ssh } = yield* resolveSandboxSsh({
        baseDir: `${root}/data`,
        homeDirectory: "/home/u",
        userDataPath: `${root}/config`,
      });
      assert.deepEqual(ssh, {
        clientArgs: [
          "-F",
          `${own}/config`,
          "-o",
          `IdentityFile="${own}/id_ed25519"`,
          "-o",
          `UserKnownHostsFile="${own}/known_hosts"`,
          "-o",
          "IdentityAgent=/run/flatpak/ssh-auth",
        ],
        sshDirectory: own,
        knownHosts: "/home/u/.ssh/known_hosts",
      });
      // ssh refuses to start when `-F` names a missing file.
      assert.notInclude(yield* fs.readFileString(`${own}/config`), "evil");

      const shared = `${server}/id_ed25519`;
      yield* fs.writeFileString(shared, "key");
      yield* refreshIdentity;
      assert.equal(yield* fs.readFileString(`${own}/id_ed25519`), "key");
      assert.equal((yield* fs.stat(`${own}/id_ed25519`)).mode & 0o777, 0o600);

      yield* fs.writeFileString(`${root}/secret`, "secret");
      for (const plant of [
        fs.symlink(`${root}/secret`, shared),
        fs.writeFileString(shared, "x".repeat(20_000)),
        Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [shared])),
      ]) {
        yield* fs.remove(shared, { force: true });
        yield* plant;
        yield* refreshIdentity;
        assert.deepEqual(yield* fs.readDirectory(own), ["config"]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("pairs with one host at a time", () =>
    Effect.gen(function* () {
      const ssh = yield* DesktopSshEnvironment.make({});
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const running = yield* Effect.forkScoped(ssh.pairEnvironment({ target }));
      yield* Effect.yieldNow;
      assert.isUndefined(running.pollUnsafe());
      assert.deepEqual(yield* ssh.pairEnvironment({ target }), { type: "busy" });
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.never),
      ),
      Effect.provideService(ElectronDialog.ElectronDialog, {} as never),
      Effect.provideService(ElectronWindow.ElectronWindow, {} as never),
      Effect.provideService(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, {} as never),
      Effect.provide(Layer.mergeAll(SecureRandom.layerWebCrypto, NodeServices.layer)),
    ),
  );
});
