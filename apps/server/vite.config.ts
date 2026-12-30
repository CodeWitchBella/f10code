import "vite-plus/test/config";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown embeds the server assets, the Pi extension and the VM guest image files.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { productNameTransform } from "../../scripts/lib/product-name-plugin.ts";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import rootPackageJson from "../../package.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// NSIS install time tracks file count, not bytes.
import { cliAssets } from "../../scripts/lib/cli-assets.ts";
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

const sourceDir = NodePath.join(import.meta.dirname, "src");
const serverAssets = Object.fromEntries(
  NodeFS.globSync("**/*.raw.{html,js,mjs,cjs}", { cwd: sourceDir })
    .sort()
    .map((file) => [
      file.replaceAll("\\", "/"),
      NodeFS.readFileSync(NodePath.join(sourceDir, file), "utf8"),
    ]),
);

// The server builds VM images from these (`guestImageSources`); a packaged one has no checkout.
const vmGuestImageDir = NodePath.join(import.meta.dirname, "../../packages/vm-firecracker/image");
const vmGuestImage = NodeFS.readdirSync(vmGuestImageDir)
  .toSorted()
  .map((name) => ({
    name,
    content: NodeFS.readFileSync(NodePath.join(vmGuestImageDir, name), "utf8"),
  }));
// The guest agent's static binary (`node scripts/cli.ts build` compiles it), which VMs get on a
// drive of its own (`guestAgentDrive.ts`); a bundle without it runs no VM.
const prebuiltVmGuestAgentPath = process.env.T3CODE_VM_GUEST_AGENT;
// VMs run their host's architecture.
// oxlint-disable-next-line t3code/no-global-process-runtime -- the build's own host, before any Effect runtime.
const vmGuestAgentTarget = (process.env.T3CODE_PACK_EXE_TARGET?.trim() || process.arch).endsWith(
  "arm64",
)
  ? "aarch64-unknown-linux-musl"
  : "x86_64-unknown-linux-musl";
const vmGuestAgentPath =
  prebuiltVmGuestAgentPath ||
  NodePath.join(
    import.meta.dirname,
    `../../native/vm-agent/target/${vmGuestAgentTarget}/release/t3-vm-agent`,
  );
const vmGuestAgent =
  prebuiltVmGuestAgentPath || NodeFS.existsSync(vmGuestAgentPath)
    ? NodeZlib.gzipSync(NodeFS.readFileSync(vmGuestAgentPath), { level: 9 }).toString("base64")
    : null;
// The host files' manifest (scripts/f10-vm-host.ts): the release's, or a dev checkout's record of
// them. A bundle without one downloads no VM image.
const vmHostFilesPath =
  process.env.T3CODE_VM_HOST_FILES ||
  NodePath.join(import.meta.dirname, "../../packages/host-files/host-files.json");
const vmHostFiles = NodeFS.existsSync(vmHostFilesPath)
  ? JSON.parse(NodeFS.readFileSync(vmHostFilesPath, "utf8"))
  : null;
// Each architecture's root filesystem, from a folder of the manifests CI attested
// (scripts/f10-manifest.sh fetch-rootfs). A bundle without them downloads no VM image.
const rootfsManifests = process.env.T3CODE_VM_ROOTFS;
const readRootfsPin = (directory: string, architecture: string) => {
  const file = NodePath.join(directory, `${architecture}.json`);
  const manifest = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const pin = {
    inputsHash: manifest.inputsHash,
    sha256: manifest.rootfs?.sha256,
    size: manifest.rootfs?.size,
    downloadSize: manifest.compressed?.size,
  };
  const isHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (
    !isHash(pin.inputsHash) ||
    !isHash(pin.sha256) ||
    !Number.isInteger(pin.size) ||
    !Number.isInteger(pin.downloadSize)
  ) {
    throw new Error(`${file} is not a root filesystem's manifest.`);
  }
  return pin;
};
const vmRootfs = rootfsManifests
  ? { x64: readRootfsPin(rootfsManifests, "x64"), arm64: readRootfsPin(rootfsManifests, "arm64") }
  : null;
const serverManifestPath = NodePath.join(import.meta.dirname, "package.json");
// The desktop packager passes APP_VERSION; it can equal the manifest at a commit tagged otherwise.
const buildVersion =
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(NodePath.join(import.meta.dirname, "../.."), packageJson.version);
const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(buildVersion) ? "nightly" : "latest";
// Official release workflows set the telemetry channel; local builds and forks use "dev".
const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"];
const telemetryChannel = process.env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev";
if (!TELEMETRY_CHANNELS.includes(telemetryChannel)) {
  throw new Error(
    `T3CODE_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
  );
}

// Release workflows set F10_PACKAGED=1 on every server bundle they ship (archive, executable,
// desktop, Flatpak); packaged Linux servers refuse to run without f10-gateway. Dev and tests: unset.
const f10Packaged = process.env.F10_PACKAGED?.trim() || "0";
if (f10Packaged !== "0" && f10Packaged !== "1") {
  throw new Error(`F10_PACKAGED must be 0 or 1, got "${f10Packaged}".`);
}

// tsdown SEA needs one chunk (sourcemaps count) and Node >=25.7, so package separately.
// "bundle" emits the embedded CLI. "1" builds dist-exe/t3 from the bootstrap.
const packMode = process.env.T3CODE_PACK_EXE;
const packBootstrap = packMode === "1";
const packExecutable = packBootstrap || packMode === "bundle";
const cliAssetDir = process.env.T3CODE_CLI_ASSET_DIR ?? "";
if (packExecutable && !cliAssetDir) throw new Error("Build the executable with build:exe.");
const bundledOfficeEngines = new Set<string>();
const SEA_TARGETS = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-arm64": { platform: "win", arch: "arm64" },
  "win-x64": { platform: "win", arch: "x64" },
} as const;
const packExecutableTarget = process.env.T3CODE_PACK_EXE_TARGET?.trim();
const cliNodeVersion = rootPackageJson.engines.node;
if (packExecutable && !packExecutableTarget && process.versions.node !== cliNodeVersion) {
  throw new Error(
    `Native CLI executables must be built with Node ${cliNodeVersion}; running ${process.versions.node}.`,
  );
}
if (packExecutableTarget && !Object.hasOwn(SEA_TARGETS, packExecutableTarget)) {
  throw new Error(
    `T3CODE_PACK_EXE_TARGET must be one of ${Object.keys(SEA_TARGETS).join(", ")}, got "${packExecutableTarget}".`,
  );
}
const packExecutableTargets = packExecutableTarget
  ? [
      {
        ...SEA_TARGETS[packExecutableTarget as keyof typeof SEA_TARGETS],
        nodeVersion: cliNodeVersion,
      },
    ]
  : undefined;

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: false,
        },
      },
    },
    pack: {
      plugins: [
        productNameTransform,
        {
          // Every server module reads its version from this manifest import.
          name: "t3code:build-version",
          load(id) {
            if (NodePath.resolve(id) !== serverManifestPath) return;
            return {
              code: JSON.stringify({ ...packageJson, version: buildVersion }),
              moduleType: "json",
            };
          },
        },
        {
          // T3 always launches the user's Copilot CLI. The SDK's in-process runtime is unused, and
          // it imports koffi, which a single executable cannot load.
          name: "t3code:copilot-in-process-runtime",
          load: {
            filter: { id: /copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js$/ },
            handler: () => ({ code: "export const FfiRuntimeHost = undefined;", moduleType: "js" }),
          },
        },
        {
          // The web client beside the bundle already ships these engines.
          name: "t3code:office-engines",
          transform: {
            filter: { id: /@betteroffice/, code: /_bg\.wasm/ },
            handler: (source) => ({
              map: null,
              code: source.replaceAll(
                /new URL\("\.\/generated\/(?:edit\/)?((?:docx_edit|pptx_wasm|xlsx_wasm)_bg)\.wasm",import\.meta\.url\)/g,
                (_, engine: string) => {
                  bundledOfficeEngines.add(engine);
                  const assets = 'new URL("./client/assets/",import.meta.url)';
                  return `new URL(process.getBuiltinModule("node:fs").readdirSync(${assets}).find((name)=>name.startsWith("${engine}-")),${assets})`;
                },
              ),
            }),
          },
          buildEnd() {
            if (!packBootstrap && bundledOfficeEngines.size !== 3)
              this.error("BetterOffice changed how it locates its engines.");
          },
        },
      ],
      // SEA embeds one entry; expose the workers as hidden subcommands.
      // Desktop precompiles server.mjs. Shared chunks can also be named server-<hash>.mjs.
      entry: packBootstrap
        ? ["src/bin.ts"]
        : packExecutable
          ? ["src/binMain.ts"]
          : ["src/bin.ts", "src/claude-history-worker.ts", "src/server.ts"],
      outDir: packBootstrap ? "dist-exe" : packExecutable ? cliAssetDir : "dist",
      sourcemap: !packExecutable,
      // V8 keeps every loaded module's source resident.
      minify: true,
      clean: true,
      outputOptions: {
        // One non-ASCII character makes V8 store a chunk's whole source as UTF-16.
        charset: "ascii",
        keepNames: true,
        // The SEA main can only resolve built-ins; bin.ts serves the CLI's chunks from SEA assets.
        ...(packBootstrap ? { codeSplitting: false } : {}),
      },
      ...(packBootstrap
        ? {
            exe: {
              fileName: "t3",
              outDir: "dist-exe",
              ...(packExecutableTargets ? { targets: packExecutableTargets } : {}),
              // Node SEA useCodeCache breaks import(), which the server needs.
              seaConfig: {
                useCodeCache: false,
                // The bootstrap loads the embedded CLI with require(esm).
                execArgv: ["--require-module"],
                assets: cliAssets(cliAssetDir),
              },
            },
          }
        : {}),
      // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      deps: {
        // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
        alwaysBundle: shouldBundleCliDependency,
        neverBundle: (id: string) =>
          (packBootstrap && id === "./binMain.ts") || isExternalCliDependency(id),
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: {
        __T3CODE_SERVER_ASSETS__: JSON.stringify(serverAssets),
        __T3CODE_PI_MCP_EXTENSION__: JSON.stringify(
          NodeFS.readFileSync(
            new URL("../../packages/provider-pi/src/server/mcpExtension.ts", import.meta.url),
            "utf8",
          ),
        ),
        __T3CODE_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify(telemetryChannel),
        __T3CODE_VM_GUEST_IMAGE__: JSON.stringify(vmGuestImage),
        __T3CODE_VM_GUEST_AGENT__: JSON.stringify(vmGuestAgent),
        __T3CODE_VM_HOST_FILES__: JSON.stringify(vmHostFiles),
        __T3CODE_VM_ROOTFS__: JSON.stringify(vmRootfs),
        __F10_PACKAGED__: JSON.stringify(f10Packaged === "1"),
        // Drops the in-VM replay, which only servers run from source have.
        __F10_SERVER_BUNDLE__: "true",
      },
    },
    test: {
      // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes on CI.
      fileParallelism: !process.env.CI,
      // Vitest refuses projects with different worker counts in one group.
      sequence: { sequencer: WeightedShardSequencer, groupOrder: process.env.CI ? 0 : 1 },
      maxWorkers: 6,
      setupFiles: [
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
