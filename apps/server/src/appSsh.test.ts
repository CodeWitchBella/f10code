import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as AppSsh from "./appSsh.ts";
import * as ServerConfig from "./config.ts";
import { SandboxMode } from "./sandboxMode.ts";

const exited = ChildProcessSpawner.makeHandle({
  pid: ChildProcessSpawner.ProcessId(1),
  stdout: Stream.empty,
  stderr: Stream.empty,
  all: Stream.empty,
  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
  exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
  isRunning: Effect.succeed(false),
  kill: () => Effect.void,
  stdin: Sink.drain,
  getInputFd: () => Sink.drain,
  getOutputFd: () => Stream.empty,
  unref: Effect.succeed(Effect.void),
});

const keyOf = (
  sandboxMode: boolean,
  baseDir: string,
  keygens: Array<string>,
  flatpakInfo: string | null = null,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // Stands in for ssh-keygen: writes the pair at `-f`.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        const file = args[args.indexOf("-f") + 1]!;
        keygens.push(file);
        yield* fs.writeFileString(file, "PRIVATE");
        yield* fs.writeFileString(`${file}.pub`, "ssh-ed25519 AAAA F10 Code\n");
        return exited;
      }).pipe(Effect.orDie),
    );
    const appSsh = yield* AppSsh.AppSsh.pipe(
      Effect.provide(
        AppSsh.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
              Layer.succeed(SandboxMode, sandboxMode),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        ),
      ),
    );
    return yield* Effect.all([appSsh.key, appSsh.key], { concurrency: 2 });
  }).pipe(Effect.provideService(HostProcess.FlatpakInfo, flatpakInfo));

describe("AppSsh", () => {
  it.effect("gives the app's key and the host agent commands only in sandbox mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const keygens: Array<string> = [];

      assert.deepEqual(yield* keyOf(false, baseDir, keygens), [null, null]);
      assert.deepEqual(keygens, []);

      const [first, second] = yield* keyOf(true, baseDir, keygens);
      assert.deepEqual(first, {
        publicKey: "ssh-ed25519 AAAA F10 Code",
        hostAgentConnected: false,
        hostAgentGrantCommand: "flatpak override --user --socket=ssh-auth app.f10code.F10Code",
        hostAgentRevokeCommand: "flatpak override --user --nosocket=ssh-auth app.f10code.F10Code",
      });
      assert.deepEqual(second, first);
      assert.deepEqual(keygens, [`${baseDir}/ssh/id_ed25519`]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names the Flatpak's own app id in the host agent commands", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const [key] = yield* keyOf(true, baseDir, [], "[Application]\nname=org.example.Fork\n");
      assert.equal(
        key?.hostAgentGrantCommand,
        "flatpak override --user --socket=ssh-auth org.example.Fork",
      );
      assert.equal(
        key?.hostAgentRevokeCommand,
        "flatpak override --user --nosocket=ssh-auth org.example.Fork",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("points git's ssh at the app's files only in sandbox mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const env: NodeJS.ProcessEnv = { GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" };
      const use = (sandboxMode: boolean) =>
        AppSsh.useAppSshForGit({ sandboxMode, baseDir }).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );

      yield* use(false);
      assert.equal(env.GIT_SSH_COMMAND, "ssh -i ~/.ssh/work");
      assert.isFalse(yield* fs.exists(`${baseDir}/ssh`));

      yield* use(true);
      assert.equal(
        env.GIT_SSH_COMMAND,
        `'ssh' '-F' '${baseDir}/ssh/config' '-o' 'IdentityFile="${baseDir}/ssh/id_ed25519"' '-o' 'UserKnownHostsFile="${baseDir}/ssh/known_hosts"'`,
      );
      assert.isTrue(yield* fs.exists(`${baseDir}/ssh/config`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
