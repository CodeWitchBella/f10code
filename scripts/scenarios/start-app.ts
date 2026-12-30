#!/usr/bin/env node
// The app command of e2e.config.ts: starts the dev stack of the checkout it runs in on a fresh
// T3 home. e2e stops it with a signal, which ends the scope and the processes it started.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { resolveCommandPath } from "@t3tools/shared/shell";
import {
  isAlive,
  readRecord,
  reapOrphans,
  RECORD_FILE,
  vmRuntimeRoot,
} from "@t3tools/vm-firecracker/process-records";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { harnessMetroEnv } from "../lib/harness-metro.ts";
import { run, ScenarioError } from "./shell.ts";

// The dev runner's web port is 5733 plus an offset. Mirror of BASE_WEB_PORT in dev-runner.ts.
const BASE_WEB_PORT = 5733;
// The replay a dev server registers: the real Claude CLI in a VM, answered from recordings.
const REPLAY = { instanceId: "vmReplay", model: "showcase" };
// Generated text (titles) cannot go to the replay: the server falls back to the first enabled
// real provider, else its default, Codex. So every provider it could fall back to
// is off and Codex is a command that only fails: no run reaches a paid model.
// Mirror of TEXT_GENERATION_FALLBACK_DRIVERS in shared/serverSettings.
const REAL_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "githubCopilot",
  "muse",
  "pi",
  "opencode",
  "antigravity",
];

/** Where a scenario serves a fake Linear API; nothing listens there unless one does. */
export const SCENARIO_LINEAR_PORT = 13_997;

/** The name `shimGit` gives its command. */
export const SCENARIO_GIT = "scenario-git";

/** Captures must not depend on, or show, the machine that made them. */
export const SCENARIO_MACHINE_ENV = {
  T3CODE_ENVIRONMENT_LABEL: "Scenario",
  T3CODE_ENVIRONMENT_MACHINE_KIND: "laptop",
  T3CODE_LINEAR_API_URL: `http://127.0.0.1:${SCENARIO_LINEAR_PORT}/graphql`,
};

const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Kept from the last run's home: about 1 GB that only a new version replaces.
const KEPT_VM_FILES = ["images", "claude"];

/**
 * Stops the VMs a killed run left on `home`, whose records are the only trace of them. Fails while
 * a record is left, since clearing the home would then leave its VM running for good.
 */
const stopRecordedVms = Effect.fn("startApp.stopRecordedVms")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(home);
  const folders = ["threads", "slots"].map((name) => path.join(root, "vm", name));
  const recorded = Effect.gen(function* () {
    const files = [];
    for (const folder of folders) {
      for (const name of yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))) {
        const file = path.join(folder, name, RECORD_FILE);
        if (yield* fs.exists(file)) files.push(file);
      }
    }
    return files;
  });
  for (const file of yield* recorded) {
    const record = Option.getOrUndefined(yield* readRecord(file));
    // A home copied with its records names the VMs of the home it was copied from.
    if (record === undefined || !record.stateDir.startsWith(`${root}${path.sep}`)) {
      return yield* new ScenarioError({
        message: `${file} names no VM of this home. Check whether its VM still runs, then delete the file.`,
      });
    }
    if (yield* isAlive(record.owner)) {
      return yield* new ScenarioError({
        message: `Another server (pid ${record.owner.pid}) runs VMs on ${home}. Stop it first.`,
      });
    }
  }
  if ((yield* recorded).length === 0) return;
  yield* Effect.gen(function* () {
    const units = yield* SystemdUnits.SystemdUnits;
    const runtimeRoot = yield* vmRuntimeRoot;
    for (const threadsDirectory of folders) {
      yield* reapOrphans({ threadsDirectory, runtimeRoot, units, pattern: "f10-vm-*" });
    }
  }).pipe(Effect.provide(SystemdUnits.layer));
  const left = yield* recorded;
  if (left.length > 0) {
    return yield* new ScenarioError({
      message: `Could not stop the VMs an earlier run left: ${left.join(", ")}`,
    });
  }
});

const clearHome = Effect.fn("startApp.clearHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* stopRecordedVms(home);
  const clear = (directory: string, kept: ReadonlyArray<string>) =>
    fs.readDirectory(directory).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => !kept.includes(name)),
          (name) => fs.remove(path.join(directory, name), { recursive: true, force: true }),
          { discard: true },
        ),
      ),
    );
  yield* clear(home, ["vm"]);
  yield* clear(path.join(home, "vm"), KEPT_VM_FILES);
});

export const prepareHome = Effect.fn("startApp.prepareHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* clearHome(home);
  yield* fs.makeDirectory(path.join(home, "userdata"), { recursive: true });
  yield* fs.makeDirectory(path.join(home, "bin"));
  // Editor discovery is cached, so the recording shim must exist before the server starts.
  writeFakeCli({
    directory: path.join(home, "bin"),
    name: "cursor",
    source: [
      'import { renameSync, writeFileSync } from "node:fs";',
      "const lines = process.argv.slice(2).map((arg) => `${arg}\\n`);",
      'const temp = new URL("../editor-args.txt.tmp", import.meta.url);',
      'writeFileSync(temp, lines.join(""));',
      'renameSync(temp, new URL("../editor-args.txt", import.meta.url));',
    ].join("\n"),
  });
  const noModel = writeFakeCli({
    directory: path.join(home, "bin"),
    name: "no-model",
    source: 'process.stderr.write("scenarios run no model\\n");\nprocess.exit(1);',
  });
  yield* fs.writeFileString(
    path.join(home, "userdata/settings.json"),
    yield* encodeSettings({
      defaultModelSelection: REPLAY,
      vm: { syncUserConfig: false, memoryMib: 2048 },
      providerInstances: Object.fromEntries(
        REAL_PROVIDERS.map((driver) => [
          driver,
          {
            driver,
            enabled: false,
            ...(driver === "codex" ? { config: { binaryPath: noModel } } : {}),
          },
        ]),
      ),
    }),
  );
});

/**
 * A `git` that hands over to `shimGit`'s while there is one. It is there from the start, because the
 * server remembers for a while where it found Git.
 */
const writeGitSwitch = Effect.fn("startApp.writeGitSwitch")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* resolveCommandPath("git");
  if (git === null) return yield* new ScenarioError({ message: "Git is not installed." });
  const shim = path.join(directory, SCENARIO_GIT);
  const file = path.join(directory, "git");
  yield* fs.writeFileString(
    file,
    `#!/bin/sh\n[ -x "${shim}" ] && exec "${shim}" "$@"\nexec "${git}" "$@"\n`,
  );
  yield* fs.chmod(file, 0o755);
});

/** A shell that reads no profile, so it reports the PATH it was given. */
const writePlainShell = Effect.fn("startApp.writePlainShell")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "plain-shell");
  // The server asks with `-ilc <command>`.
  yield* fs.writeFileString(
    file,
    `#!/bin/sh\n[ "$1" = "-ilc" ] && exec /bin/sh -c "$2"\nexec /bin/sh "$@"\n`,
  );
  yield* fs.chmod(file, 0o755);
  return file;
});

/** The environment that lets a server on `home` find the commands scenarios put in its `bin`. */
export const scenarioCommandEnv = Effect.fn("startApp.scenarioCommandEnv")(function* (
  home: string,
) {
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const bin = path.join(home, "bin");
  yield* writeGitSwitch(bin);
  return {
    // The server puts a login shell's PATH before its own, which would hide `bin`.
    SHELL: yield* writePlainShell(bin),
    PATH: [bin, hostEnvironment.PATH ?? ""].join(
      (yield* HostProcess.Platform) === "win32" ? ";" : ":",
    ),
  };
});

/** Whether this machine can start a VM, which every thread needs. */
export const hasKvm = Effect.service(FileSystem.FileSystem).pipe(
  Effect.flatMap((fs) => fs.access("/dev/kvm", { readable: true, writable: true })),
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

/**
 * The guest image that `t3.thread` needs. Answers whether threads can run: a machine without KVM
 * still runs the scenarios that start none.
 */
const prepareVmImage = Effect.fn("startApp.prepareVmImage")(function* (input: {
  readonly home: string;
  readonly checkout: string;
  readonly node: string;
}) {
  if (!(yield* hasKvm)) {
    yield* Console.error("No KVM here (/dev/kvm), so scenarios that start a thread are skipped.");
    return false;
  }
  return yield* run(input.node, ["scripts/vm-image.ts", "--base-dir", input.home], {
    cwd: input.checkout,
    echo: true,
  }).pipe(
    Effect.as(true),
    Effect.catchTags({
      ScenarioError: (error) =>
        Console.error(
          `No VM image, so scenarios that start a thread cannot run: ${error.message}`,
        ).pipe(Effect.as(false)),
    }),
  );
});

/** Gives `to` the image prepared for `from`, so a server on `to` can start threads as well. */
export const copyVmImage = Effect.fn("startApp.copyVmImage")(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(to, "vm"), { recursive: true });
  for (const name of KEPT_VM_FILES) {
    const source = path.join(from, "vm", name);
    if (!(yield* fs.exists(source))) continue;
    yield* run("cp", ["-a", "--reflink=auto", "--update", source, path.join(to, "vm")]);
  }
});

/** Starts a process in the caller's scope and hands each line it prints to `onLine`. */
export const start = Effect.fn("startApp.start")(function* (input: {
  readonly cwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly onLine: (line: string) => Effect.Effect<void, never, FileSystem.FileSystem>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      // Longer than the dev runner's own limit, which waits for the server to save its VMs.
      forceKillAfter: "35 seconds",
    }),
  );
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(input.onLine),
    Effect.ignore,
    Effect.forkScoped,
  );
  return child;
});

const startApp = Effect.fn("startApp")(function* (input: {
  readonly surface: "web" | "mobile";
  readonly home: string;
  readonly ports: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = yield* HostProcess.WorkingDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  yield* prepareHome(input.home);
  const vmThreads = yield* prepareVmImage({ home: input.home, checkout, node });
  const env = {
    ...hostEnvironment,
    ...(yield* scenarioCommandEnv(input.home)),
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    // A scenario can wait for an idle VM to hibernate, which takes minutes by default.
    ...(vmThreads
      ? {
          T3CODE_PROVIDER_SESSION_IDLE_TIMEOUT_SECONDS: "20",
          T3CODE_VM_IDLE_TIMEOUT_SECONDS: "3",
        }
      : {}),
    ...SCENARIO_MACHINE_ENV,
  };
  const devRunner = (mode: string, args: ReadonlyArray<string>) => [
    "scripts/dev-runner.ts",
    mode,
    "--home-dir",
    input.home,
    "--no-seed",
    ...args,
  ];

  if (input.surface === "web") {
    // e2e opens the app at this host, so the web server is told to bind exactly it. Left to its
    // default, `localhost`, it binds ::1 alone on machines that resolve the name to IPv6 first.
    const [host = "", webPort = ""] = input.ports;
    const origin = `http://${host}:${webPort}`;
    const serverPort = String(yield* net.reserveLoopbackPort());
    const token = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const credential = `${token}${token}`.replaceAll("-", "");
    // The fixture can retry this credential even if a session response was lost.
    yield* fs.writeFileString(path.join(input.home, "browser-dev-token"), credential, {
      mode: 0o600,
    });
    const ports = ["--port", serverPort, "--dev-url", origin];
    const webEnv = { ...env, T3CODE_PORT_OFFSET: String(Number(webPort) - BASE_WEB_PORT) };
    const server = yield* start({
      cwd: checkout,
      command: node,
      args: devRunner("dev:server", ports),
      env: {
        ...webEnv,
        T3CODE_DEV_ALLOWED_ORIGINS: origin,
        T3CODE_DEV_AUTH_TOKEN: credential,
      },
      onLine: (line) => (line.includes("pairingUrl:") ? Effect.void : Console.log(line)),
    });
    // Scenarios pair a second plain server directly, which the app refuses otherwise. A base
    // checkout from before that has no such config.
    const config = path.join(checkout, "apps/web/vite.scenarios.config.ts");
    const configArgs = (yield* fs.exists(config)) ? ["--config", config] : [];
    const web = yield* start({
      cwd: checkout,
      command: node,
      args: devRunner("dev:web", [...ports, "--", "--host", host, ...configArgs]),
      env: webEnv,
      onLine: Console.log,
    });
    // A web server that came up on another loopback address would leave e2e waiting out its
    // whole startup timeout; say so at once instead.
    const boundElsewhere = Effect.gen(function* () {
      const elsewhere = host === "::1" ? "127.0.0.1" : "::1";
      if (yield* net.hasListenerOnHost(Number(webPort), host)) return yield* Effect.never;
      if (!(yield* net.hasListenerOnHost(Number(webPort), elsewhere))) {
        return yield* new ScenarioError({ message: "The web server is not listening yet." });
      }
      yield* Console.error(
        `The web server listens on ${elsewhere}:${webPort}, not on ${host}: it ignored --host.`,
      );
      return 1;
    }).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- polls until the web server binds somewhere; raced against the server and web exit codes below
      Effect.retry({
        schedule: Schedule.spaced("1 second"),
        while: (error) => error._tag === "ScenarioError",
      }),
    );
    return yield* Effect.raceAll([server.exitCode, web.exitCode, boundElsewhere]);
  }

  // The device is another machine: the server listens on every interface, and Metro serves the
  // dev client its JavaScript. Tests mint their own pairing links, so the startup one is dropped.
  const [serverPort = "", metroPort = "", host = ""] = input.ports;
  const server = yield* start({
    cwd: checkout,
    command: node,
    args: devRunner("dev:server", ["--host", "0.0.0.0", "--port", serverPort]),
    env,
    onLine: (line) => (line.includes("pairingUrl:") ? Effect.void : Console.log(line)),
  });
  yield* net.hasListenerOnHost(Number(serverPort), "127.0.0.1").pipe(
    Effect.filterOrFail(
      (listening) => listening,
      () => new ScenarioError({ message: "The server is not listening yet." }),
    ),
    Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 600 }),
  );
  const metro = yield* start({
    cwd: path.join(checkout, "apps/mobile"),
    command: "npx",
    args: [
      "expo",
      "start",
      "--dev-client",
      "--scheme",
      "f10code-dev",
      "--lan",
      "--port",
      metroPort,
    ],
    env: {
      ...env,
      APP_VARIANT: "development",
      CI: "1",
      // Lazily fetched chunks sometimes arrive broken on pool devices.
      EXPO_NO_METRO_LAZY: "1",
      ...harnessMetroEnv(path.join(checkout, "apps/mobile")),
      REACT_NATIVE_PACKAGER_HOSTNAME: host,
    },
    onLine: Console.log,
  });
  return yield* Effect.raceFirst(server.exitCode, metro.exitCode);
});

const command = Command.make(
  "start-app",
  {
    surface: Argument.Literals("surface", ["web", "mobile"]).pipe(
      Argument.withDescription(
        "web: server and Vite. mobile: server on every interface and Metro.",
      ),
    ),
    home: Argument.String("t3-home").pipe(Argument.withDescription("T3 home to recreate.")),
    ports: Argument.String("port").pipe(
      Argument.withDescription(
        "web: <host> <web-port>. mobile: <server-port> <metro-port> <host>.",
      ),
      Argument.variadic(),
    ),
  },
  (input) =>
    startApp(input).pipe(
      Effect.flatMap((exitCode) =>
        Effect.sync(() => {
          process.exitCode = Number(exitCode) || 1;
        }),
      ),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer, NetService.layer]),
    NodeRuntime.runMain,
  );
}
