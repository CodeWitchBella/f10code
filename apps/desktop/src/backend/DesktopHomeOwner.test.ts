// oxlint-disable effecttsgo/node-builtin-import -- Plants pipes, which FileSystem can't make.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
  serverInFlatpakSandbox = false,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
          serverInFlatpakSandbox,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              DesktopConfig.layerTest({ T3CODE_HOME: home, XDG_CONFIG_HOME: `${home}/config` }),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Picks where the test runs, outside Effect.
  it.effect.runIf(NodeOS.platform() === "linux")(
    "answers for a sandboxed server's folder, whatever that server put there",
    () =>
      withTempHome(
        (userdata) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

            const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
            lock.exec("BEGIN EXCLUSIVE;");
            const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
            yield* TestClock.adjust("1 minute");
            assert.isFalse(yield* Fiber.join(owned), "the lock is seen through the second name");
            lock.close();
            assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

            yield* fs.remove(`${userdata}/server-owner.sqlite`);
            yield* Effect.sync(() =>
              NodeChildProcess.execFileSync("mkfifo", [
                `${userdata}/server-owner.sqlite`,
                `${userdata}/server-runtime.json`,
              ]),
            );
            assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());
            assert.isTrue(Option.isNone(yield* DesktopHomeOwner.readLiveHomeOwner()));
            const { mainPrivateDir } = yield* DesktopEnvironment.DesktopEnvironment;
            assert.deepEqual(yield* fs.readDirectory(mainPrivateDir), []);
          }),
        true,
      ),
  );
});

describe("DesktopHomeOwner.homeOwnedMessage", () => {
  it("gives a background service owner a stop command that names the T3 home", () => {
    const message = DesktopHomeOwner.homeOwnedMessage(
      Option.some({ pid: 24684, port: 3773, serviceManaged: true, serverVersion: "0.1.16" }),
      "C:\\Users\\me\\.t3",
    );
    assert.match(message, /`f10 service uninstall --base-dir \S+/);
    assert.include(message, 'f10 service uninstall --base-dir "C:\\Users\\me\\.t3"');
  });

  it("names a known home when no owner is recorded, and stays generic when the home is unknown", () => {
    assert.include(
      DesktopHomeOwner.unknownHomeOwnerMessage("/home/me/.t3"),
      '`--base-dir "/home/me/.t3"`',
    );
    assert.notInclude(DesktopHomeOwner.unknownHomeOwnerMessage(null), '--base-dir "');
  });
});
