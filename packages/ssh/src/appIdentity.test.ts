import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { appGitSshCommand, appSshFiles, ensureAppSshKey, prepareAppSsh } from "./appIdentity.ts";

const exited = (exitCode: number, stdout = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdout: stdout === "" ? Stream.empty : Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

/** Stands in for ssh-keygen: writes the pair at `-f`. */
const fakeKeygen = (fs: FileSystem.FileSystem, calls: Array<ReadonlyArray<string>>) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) return exited(1);
      const args = command.args.map(String);
      calls.push([command.command, ...args]);
      const file = args[args.indexOf("-f") + 1]!;
      yield* fs.writeFileString(file, "PRIVATE");
      yield* fs.writeFileString(`${file}.pub`, "ssh-ed25519 AAAA F10 Code\n");
      return exited(0);
    }).pipe(Effect.orDie),
  );

describe("app ssh identity", () => {
  it.effect("makes the key once and reuses it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = appSshFiles(yield* Path.Path, yield* fs.makeTempDirectoryScoped());
      const calls: Array<ReadonlyArray<string>> = [];
      const ensure = ensureAppSshKey(files).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeKeygen(fs, calls)),
      );

      assert.equal(yield* ensure, "ssh-ed25519 AAAA F10 Code");
      assert.equal(yield* ensure, "ssh-ed25519 AAAA F10 Code");
      assert.deepEqual(calls, [
        ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "F10 Code", "-f", files.identity],
      ]);
      assert.equal((yield* fs.stat(files.directory)).mode & 0o777, 0o700);
      assert.include(yield* fs.readFileString(files.config), "StrictHostKeyChecking accept-new");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a config the user edited", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = appSshFiles(yield* Path.Path, yield* fs.makeTempDirectoryScoped());
      yield* prepareAppSsh(files);
      yield* fs.writeFileString(files.config, "Host box\n");
      yield* prepareAppSsh(files);
      assert.equal(yield* fs.readFileString(files.config), "Host box\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails when ssh-keygen does", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = appSshFiles(yield* Path.Path, yield* fs.makeTempDirectoryScoped());
      const error = yield* ensureAppSshKey(files).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(exited(2))),
        ),
        Effect.flip,
      );
      assert.equal(error._tag, "AppSshKeyError");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("quotes Git's ssh command for its shell and escapes ssh's % tokens", () =>
    Effect.gen(function* () {
      const files = appSshFiles(yield* Path.Path, "/home/o'neil/app data %h");
      assert.equal(
        appGitSshCommand(files),
        `'ssh' '-F' '/home/o'\\''neil/app data %h/ssh/config' '-o' 'IdentityFile="/home/o'\\''neil/app data %%h/ssh/id_ed25519"' '-o' 'UserKnownHostsFile="/home/o'\\''neil/app data %%h/ssh/known_hosts"'`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a folder ssh can't quote", () =>
    Effect.gen(function* () {
      const files = appSshFiles(yield* Path.Path, '/home/a"b');
      const error = yield* prepareAppSsh(files).pipe(Effect.flip);
      assert.include(error.message, "double quote");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rewrites a lost public key from the private one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = appSshFiles(yield* Path.Path, yield* fs.makeTempDirectoryScoped());
      yield* prepareAppSsh(files);
      yield* fs.writeFileString(files.identity, "PRIVATE");
      const calls: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          calls.push([command.command, ...command.args.map(String)]);
        }
        return Effect.succeed(exited(0, "ssh-ed25519 BBBB F10 Code\n"));
      });
      const key = yield* ensureAppSshKey(files).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(key, "ssh-ed25519 BBBB F10 Code");
      assert.deepEqual(calls, [["ssh-keygen", "-y", "-f", files.identity]]);
      assert.equal(yield* fs.readFileString(files.publicKey), "ssh-ed25519 BBBB F10 Code\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
