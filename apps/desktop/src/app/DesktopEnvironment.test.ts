// oxlint-disable effecttsgo/node-builtin-import -- Lists the sources that use the server's folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as EffectNodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, EffectNodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.f10/dev");
      assert.equal(production.stateDir, "/Users/alice/.f10/userdata");
    }),
  );

  // Fails when main gets a file where the sandboxed server can write. Put one that only main reads in
  // `mainPrivateDir`; add one the two share here, and have main treat what it reads as hostile.
  it.effect("keeps only shared files in the sandboxed server's folder", () =>
    Effect.gen(function* () {
      const app = "/home/u/.var/app/app.f10code.F10Code";
      const environment = yield* makeEnvironment(
        { platform: "linux", homeDirectory: "/home/u", serverInFlatpakSandbox: true },
        { XDG_CONFIG_HOME: `${app}/config`, XDG_DATA_HOME: `${app}/data` },
      );
      const inServerFolder = Object.entries(environment)
        .filter(([, value]) => typeof value === "string" && value.startsWith(`${app}/data/f10`))
        .map(([name]) => name);
      assert.sameMembers(inServerFolder, [
        "baseDir",
        "stateDir",
        "serverSettingsPath",
        "browserArtifactsDir",
      ]);

      const source = NodePath.join(import.meta.dirname, "..");
      const users = NodeFS.readdirSync(source, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts") && !/\.test\.ts$/.test(file))
        .filter((file) =>
          /nvironment\.(?:stateDir|baseDir)\b|\{ stateDir \}/i.test(
            NodeFS.readFileSync(NodePath.join(source, file), "utf8"),
          ),
        );
      assert.sameMembers(users, [
        // Only names the home in a message.
        "app/DesktopApp.ts",
        // Names the control socket after the state folder; the socket is in main's runtime folder.
        "app/DesktopAppActivation.ts",
        // No shim or launcher in the sandbox.
        "app/DesktopCliCommand.ts",
        "app/DesktopCliShim.ts",
        // Its marker from before `mainPrivateDir`, which hides or shows one notice.
        "app/DesktopFlatpakMigrationNotice.ts",
        // Never in the sandbox, whose home is not `~/.f10`.
        "app/DesktopUpstreamHomeImport.ts",
        // Reads and distrusts a file from before `mainPrivateDir`.
        "app/sandboxImport.ts",
        // Tell the server where its folder is.
        "backend/DesktopBackendConfiguration.ts",
        // The server's runtime record, compared with the PID main started.
        "backend/DesktopBackendPool.ts",
        // The server's ownership lock and record: whether another server has the home.
        "backend/DesktopHomeOwner.ts",
        // The server's environment id.
        "ipc/methods/localEnvironment.ts",
        // Its cache is off in the sandbox.
        "shell/DesktopShellEnvironment.ts",
        // Windows only.
        "wsl/DesktopWslServerTree.ts",
      ]);
    }),
  );
});
