import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@t3tools/contracts/managedPolicy";
import { CLI_COMMAND, PRODUCT_NAME, RELEASE_FEED_URL } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as BootService from "../cloud/bootService.ts";
import { installedReleaseTrack, saveReleaseTrack } from "../cloud/releaseTrack.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { repointLauncher, resolveMirrorVersion, runUpdate, updateCommand } from "./update.ts";

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const emptyBootServiceLayer = (input: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-service-home-" });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (command) =>
          command.command === "busctl"
            ? Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected boot service command: ${command.command}`),
      });
      return BootService.layer({
        baseDir: input.baseDir,
        logsDir: input.logsDir,
        cliVersion: "0.0.0",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected boot service http request")),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

const unusedProcessRunnerLayer = Layer.succeed(
  ProcessRunner.ProcessRunner,
  ProcessRunner.ProcessRunner.of({
    run: () => Effect.die("unexpected process run"),
  }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/t3code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.equal(
      yield* resolve("stable", "win32", "x64", "'version': '1.4.0'\nfiles: []\n"),
      "1.4.0",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/t3code/latest-mac.yml?token=abc",
      "https://updates.example.com/t3code/nightly-linux-arm64.yml?token=abc",
      "https://updates.example.com/t3code/latest.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.effect("leaves an apt install to apt: nothing downloaded, recorded or restarted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-deb-" });
    const home = `${root}/home`;
    const error = yield* Command.runWith(updateCommand, { version: "1.2.3" })([
      "--base-dir",
      home,
      "--yes",
    ]).pipe(
      Effect.provideService(HostProcess.ExecutablePath, "/usr/lib/f10code-server/t3"),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.flip,
    );
    assert.include(
      String((error as { readonly userMessage?: string }).userMessage),
      "sudo apt install --only-upgrade 'f10code-*'",
    );
    assert.isFalse(yield* fs.exists(home));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        Layer.fresh(TestConsole.layer),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("no download expected")),
        ),
      ),
    ),
  ),
);

it.effect(
  "looks for the newest release on F10 Code's feed, or the one T3CODE_RELEASE_BASE_URL names",
  () =>
    Effect.gen(function* () {
      const newest = (environment: Record<string, string>) => {
        const requested: string[] = [];
        return runUpdate({
          baseDir: "/unused",
          logsDir: "/unused",
          databasePath: "/unused",
          serverRuntimeStatePath: "/unused",
          channel: "stable",
          requestedVersion: undefined,
          allowDowngrade: false,
          assumeYes: true,
        }).pipe(
          Effect.flip,
          Effect.map((error) => ({ message: error.message, requested })),
          Effect.provide(
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
              unusedProcessRunnerLayer,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => {
                  requested.push(request.url);
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                  );
                }),
              ),
              Layer.fresh(TestConsole.layer),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(HostProcess.Environment, environment),
        );
      };

      const feed = yield* newest({ PATH: "" });
      assert.deepStrictEqual(feed.requested, [`${RELEASE_FEED_URL}/latest-linux.yml`]);
      assert.include(feed.message, `from ${PRODUCT_NAME}'s update mirror`);
      const local = yield* newest({
        PATH: "",
        T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:48231/releases",
      });
      assert.deepStrictEqual(local.requested, ["http://127.0.0.1:48231/releases/latest-linux.yml"]);
    }),
);

it.layer(NodeServices.layer)("t3 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly channel?: "stable" | "nightly"; readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
          unusedProcessRunnerLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages T3 Code updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "nightly" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "stable", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages T3 Code updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("follows Stable without downgrading a Nightly it has not reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-track-" });
      yield* saveReleaseTrack(baseDir, "nightly");
      yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: `${baseDir}/statev2.sqlite`,
        serverRuntimeStatePath: `${baseDir}/server-runtime.json`,
        channel: "stable",
        requestedVersion: undefined,
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(undefined),
            emptyBootServiceLayer({ baseDir, logsDir: baseDir }),
            unusedProcessRunnerLayer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(HttpClientResponse.fromWeb(request, new Response("version: 0.0.1"))),
              ),
            ),
          ),
        ),
      );
      assert.equal(yield* installedReleaseTrack(baseDir), "latest");
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/t3code" },
        { channel: "stable" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update launcher", (it) => {
  it.effect.each([
    { via: "the physical T3 home", symlinked: false },
    { via: "a symlink to the T3 home", symlinked: true },
    { via: "an alias to the launcher", symlinked: false, throughAlias: true },
  ])("updates the version a legacy symlink runs using $via", ({ symlinked, throughAlias }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }));
      const home = path.join(root, "home");
      const alias = path.join(root, "home-link");
      const baseDir = symlinked ? alias : home;
      const oldExe = path.join(home, "runtime/versions/1.0.0/t3");
      const newExe = path.join(baseDir, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(home);
      if (symlinked) yield* fs.symlink(home, alias);
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const command = throughAlias ? path.join(root, "t3") : launcher;
      if (throughAlias) yield* fs.symlink("bin/t3", command);
      const script = path.join(root, "bin/t3-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: command,
        baseDir,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      if (throughAlias) assert.equal(yield* fs.readLink(command), "bin/t3");
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", `${CLI_COMMAND}.cmd`);
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", `${CLI_COMMAND}.cmd`);
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", `${CLI_COMMAND}.cmd`);
      const wrapped = `@echo off\r\nset T3_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "t3.exe");
        const targetEntryPath = path.join(linkedHome, "runtime", "versions", "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", `${CLI_COMMAND}.cmd`);
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "t3.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "t3.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", `${CLI_COMMAND}.cmd`);
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "t3");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin", CLI_COMMAND);
        const alias = path.join(root, "alias", CLI_COMMAND);
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable", CLI_COMMAND);
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/t3");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/t3\n" },
    { name: "Windows launcher records", recorded: "C:\\t3.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after t3 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "t3"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the T3 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "t3");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/t3"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/t3"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches t3.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/t3"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const copy = path.join(root, "copy/t3");
      const foreign = path.join(root, "foreign/t3");
      const elsewhere = path.join(root, "elsewhere/t3");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/t3");
      const otherLauncher = path.join(root, "other/bin/t3");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/t3"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason = "This database has migrations that t3@0.1.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.1.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.1.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "t3@0.1.8 could not confirm it supports this database (its check exited with code 1), so t3 did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });
      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const requested: string[] = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`t3 v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowDowngrade: true,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            // A runtime already on disk is used only while the feed still lists its release.
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requested.push(request.url);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(`${"0".repeat(64)}  t3-${targetVersion}-linux-x64.tar.gz\n`),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.deepStrictEqual(requested, [`${RELEASE_FEED_URL}/v${targetVersion}/SHA256SUMS`]);
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(error?.message, failure);
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(preflightArgs, [
        [
          "__service-preflight",
          "--database-path",
          databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});
