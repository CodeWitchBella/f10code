#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEVELOPMENT_ICON_OVERRIDES } from "../../../scripts/lib/brand-assets.ts";
import { cliAssets } from "../../../scripts/lib/cli-assets.ts";
import { findEsmImportsOfExternalPackages } from "../../../scripts/lib/cli-executable-imports.ts";
import rootPackageJson from "../../../package.json" with { type: "json" };
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  ServerCliBootstrapTooLargeError,
  ServerCliBuildAssetMissingError,
  ServerCliCommandExitError,
  ServerCliDevelopmentIconSourceMissingError,
  ServerCliDevelopmentIconTargetMissingError,
  ServerCliExecutableImportError,
  ServerCliVmProxyMissingError,
  ServerCliVmReplayBundledError,
  ServerCliVmReplayTextMissingError,
} from "./cliErrors.ts";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../../..", import.meta.url))),
);

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.StandardCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = yield* child.exitCode;

  if (exitCode !== 0) {
    return yield* new ServerCliCommandExitError({
      command: command.command,
      args: command.args.map(String),
      cwd: command.options.cwd,
      exitCode,
    });
  }
});

const applyDevelopmentIconOverrides = Effect.fn("applyDevelopmentIconOverrides")(function* (
  repoRoot: string,
  serverDir: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  for (const override of DEVELOPMENT_ICON_OVERRIDES) {
    const sourcePath = path.join(repoRoot, override.sourceRelativePath);
    const targetPath = path.join(serverDir, override.targetRelativePath);

    if (!(yield* fs.exists(sourcePath))) {
      return yield* new ServerCliDevelopmentIconSourceMissingError({ sourcePath });
    }
    if (!(yield* fs.exists(targetPath))) {
      return yield* new ServerCliDevelopmentIconTargetMissingError({ targetPath });
    }

    yield* fs.copyFile(sourcePath, targetPath);
  }

  yield* Effect.log("[cli] Applied development icon overrides to dist/client");
});

/** The guest agent's Rust target for each platform whose servers run VMs. */
const VM_GUEST_AGENT_TARGETS: Readonly<Record<string, string>> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
};

// The server bundle inlines the guest agent VMs boot with, so a bundle for a VM host must not ship
// without it. T3CODE_VM_GUEST_AGENT names a prebuilt agent instead.
const buildVmGuestAgent = Effect.fn("buildVmGuestAgent")(function* (
  repoRoot: string,
  platform: string,
  verbose: boolean,
) {
  const rustTarget = VM_GUEST_AGENT_TARGETS[platform];
  if (rustTarget === undefined) return;
  if (Option.isSome(yield* Config.NonEmptyString("T3CODE_VM_GUEST_AGENT").pipe(Config.option)))
    return;
  const path = yield* Path.Path;
  yield* Effect.log("[cli] Building the VM guest agent...");
  yield* runCommand(
    ChildProcess.make(
      "cargo",
      [
        "build",
        "--release",
        "--locked",
        "--target",
        rustTarget,
        "--manifest-path",
        path.join(repoRoot, "native/vm-agent/Cargo.toml"),
      ],
      { stdout: verbose ? "inherit" : "ignore", stderr: "inherit", shell: false },
    ),
  );
});

// Text of the VM replay and of the proxy branch that uses it, which only dev servers may have.
const VM_REPLAY_TEXT = {
  "apps/server/scripts/vm-replay/player.ts": "toolu_replay_",
  "apps/server/scripts/vm-replay/recordings.ts": "plan questions fixture complete",
  "apps/server/scripts/vm-replay/replay.ts": "replay-runs-only-in-vm-threads",
  "packages/vm-firecracker/src/VmProxy.ts": "This VM's thread could not be read.",
};

// The VM proxy's name for the provider API. Every server bundle holds it, so a check that can't
// find it looked at the wrong files.
const VM_PROXY_TEXT = "api.t3.internal";

/** Fails a build whose code could answer a VM's API requests from the replay. */
const assertNoVmReplay = Effect.fn("assertNoVmReplay")(function* (
  repoRoot: string,
  bundlePaths: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const bundles = yield* Effect.forEach(bundlePaths, (bundlePath) =>
    Effect.map(fs.readFileString(bundlePath), (code) => ({ bundlePath, code })),
  );
  if (!bundles.some(({ code }) => code.includes(VM_PROXY_TEXT))) {
    return yield* new ServerCliVmProxyMissingError({ files: bundles.length, text: VM_PROXY_TEXT });
  }
  for (const [sourcePath, text] of Object.entries(VM_REPLAY_TEXT)) {
    // Text its source no longer has would pass any bundle.
    if (!(yield* fs.readFileString(path.join(repoRoot, sourcePath))).includes(text)) {
      return yield* new ServerCliVmReplayTextMissingError({ sourcePath, text });
    }
    const found = bundles.find(({ code }) => code.includes(text));
    if (found !== undefined) {
      return yield* new ServerCliVmReplayBundledError({ bundlePath: found.bundlePath, sourcePath });
    }
  }
  yield* Effect.log(`[cli] No VM replay in ${bundles.length} bundled files`);
});

const buildCmd = Command.make(
  "build",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* buildVmGuestAgent(
        repoRoot,
        `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`,
        config.verbose,
      );

      yield* Effect.log("[cli] Running tsdown...");
      yield* runCommand(
        ChildProcess.make(process.execPath, ["--run", "build:bundle"], {
          cwd: serverDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: false,
        }),
      );

      const distDir = path.join(serverDir, "dist");
      const bundled = (yield* fs.readDirectory(distDir, { recursive: true })).filter(
        (file) => /\.[cm]?js$/u.test(file) && !file.startsWith("client/"),
      );
      yield* assertNoVmReplay(
        repoRoot,
        bundled.map((file) => path.join(distDir, file)),
      );

      const webDist = path.join(repoRoot, "apps/web/dist");
      const clientTarget = path.join(distDir, "client");

      if (yield* fs.exists(webDist)) {
        yield* fs.copy(webDist, clientTarget);
        yield* applyDevelopmentIconOverrides(repoRoot, serverDir);
        yield* Effect.log("[cli] Bundled web app into dist/client");
      } else {
        yield* Effect.logWarning("[cli] Web dist not found. Skipping client bundle.");
      }
    }),
).pipe(Command.withDescription("Build the server package (tsdown + bundle web client)."));

const buildExeCmd = Command.make(
  "build-exe",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
    target: Flag.String("target").pipe(
      Flag.withDescription(
        "Cross-build for <platform>-<arch> in nodejs.org naming (for example darwin-x64); defaults to the host.",
      ),
      Flag.optional,
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* Effect.log("[cli] Building single-executable...");
      const target = Option.getOrUndefined(config.target);
      yield* buildVmGuestAgent(
        repoRoot,
        target ?? `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`,
        config.verbose,
      );
      const spawnCommand = yield* resolveSpawnCommand("vp", ["pack"]);
      const cliAssetDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-asset-" });
      const pack = (packMode: "bundle" | "1") =>
        runCommand(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: serverDir,
            env: {
              ...process.env,
              T3CODE_PACK_EXE: packMode,
              T3CODE_CLI_ASSET_DIR: cliAssetDir,
              T3CODE_PACK_EXE_TARGET: target ?? "",
            },
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: spawnCommand.shell,
          }),
        );

      yield* pack("bundle");
      yield* pack("1");

      // Executables reject non-builtin imports even when bundling succeeds; inspect the emitted graph.
      const bootstrapPath = path.join(serverDir, "dist-exe/bin.mjs");
      const cliModulePaths = Object.values(cliAssets(cliAssetDir));
      for (const bundlePath of [bootstrapPath, ...cliModulePaths]) {
        const specifiers = findEsmImportsOfExternalPackages(yield* fs.readFileString(bundlePath));
        if (specifiers.length > 0) {
          return yield* new ServerCliExecutableImportError({ bundlePath, specifiers });
        }
      }
      yield* assertNoVmReplay(repoRoot, [bootstrapPath, ...cliModulePaths]);
      // The service launcher's memory win depends on the CLI staying out of the bootstrap.
      const bootstrapBytes = (yield* fs.stat(bootstrapPath)).size;
      if (bootstrapBytes > 1024 * 1024) {
        return yield* new ServerCliBootstrapTooLargeError({
          bootstrapPath,
          bytes: Number(bootstrapBytes),
        });
      }
      yield* Effect.log(
        "[cli] Built dist-exe/t3 (expects client/, resource-monitor/, and the runtime-external node_modules beside it; scripts/build-cli-archive.ts assembles that tree)",
      );
    }),
).pipe(
  Command.withDescription(
    `Build the server as a Node single-executable. Native builds require Node ${rootPackageJson.engines.node}; explicit cross-target builds need a Node 25.7+ host for --build-sea. Linux ARM64 builds only on a Linux ARM64 host. The binary still resolves native packages from a node_modules tree beside it.`,
  ),
);

/** Publish after the GitHub release exists; the launcher downloads from it. */
const publishCmd = Command.make(
  "publish",
  {
    packagesDir: Flag.String("packages-dir").pipe(
      Flag.withDescription("Output dir of scripts/build-npm-launcher.ts."),
    ),
    tag: Flag.String("tag").pipe(Flag.withDefault("latest")),
    access: Flag.String("access").pipe(Flag.withDefault("public")),
    provenance: Flag.Boolean("provenance").pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const packagesDir = path.resolve(config.packagesDir);
      const launcherTarball = path.join(packagesDir, "t3.tgz");
      if (!(yield* fs.exists(launcherTarball))) {
        return yield* new ServerCliBuildAssetMissingError({ assetPath: launcherTarball });
      }

      const args = ["publish", "--access", config.access, "--tag", config.tag];
      if (config.provenance) args.push("--provenance");
      if (config.dryRun) args.push("--dry-run");
      const spawnCommand = yield* resolveSpawnCommand("npm", [...args, launcherTarball]);
      yield* Effect.log(`[cli] npm ${args.join(" ")} t3.tgz`);
      yield* runCommand(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: packagesDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: spawnCommand.shell,
        }),
      );
    }),
).pipe(Command.withDescription("Publish the t3 launcher to npm."));

const cli = Command.make("cli").pipe(
  Command.withDescription("T3 server build & publish CLI."),
  Command.withSubcommands([buildCmd, buildExeCmd, publishCmd]),
);

Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer]),
  NodeRuntime.runMain,
);
