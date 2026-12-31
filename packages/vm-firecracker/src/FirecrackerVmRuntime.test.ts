// oxlint-disable effecttsgo/node-builtin-import -- gating reads the host's KVM device and images once, before any Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VmId, type VmState } from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeUserConfigDrives } from "./claudeUserConfig.ts";
import * as FirecrackerVmRuntime from "./FirecrackerVmRuntime.ts";
import { currentImageDirectory } from "./guestImage.ts";
import { vmHostFiles, VmHostFilesSource } from "@t3tools/host-files/manifest";
import { TEST_VM_HOST_FILES } from "@t3tools/host-files/testing";
import { GUEST_AGENT_BUILD_PATH } from "./guestAgentDrive.ts";
import {
  COMPATIBLE_LAUNCHER_VERSIONS,
  LAUNCHER,
  type LauncherProbe,
  VmLauncherHost,
} from "./launcher.ts";
import { processIdentity, readRecord, RECORD_FILE, writeRecord } from "./processRecords.ts";
import { type LauncherRun, makeVmBroker, probeBrokerHost, removeBrokerSetup } from "./vmBroker.ts";
import { HostCommand, INPUT_FILE } from "./hostCommand.ts";
import { fakeBroker, hostReport, type FakeBrokerRequest } from "./vmBroker.testkit.ts";
import { formatSlot } from "./vmLayout.ts";
import { brokerSlotHost, SLOT_MAP_FILE, VmSlotHost } from "./vmSlots.ts";
import * as SystemdUnits from "./systemdUnits.ts";
import * as VmProxy from "./VmProxy.ts";
import { fakeUpstream, ownThread, runGit, TEST_CERT } from "./VmProxy.testkit.ts";
import {
  VmClaudeSource,
  VmImageGate,
  VmProxyCaMadeAt,
  VmProxyHandler,
  VmRepositorySource,
  VmRuntime,
  VmRuntimeConfig,
  VmUserConfigSource,
  shortHash,
  type VmBootError,
  type VmHandle,
  type VmSetupRemake,
  type VmProxyConnection,
  type VmThreadRepository,
} from "./VmRuntime.ts";

// T3_VM_TEST_IMAGES tests images other than ~/.f10's; each runtime's T3 home links to the
// checkout's folder in it. A thread hard-links its boot files, so the images must be on the
// temporary directory's file system.
// The checkout's recorded host files (`vp run vm:image`), whose images the KVM tests boot.
const { HOST_FILES, IMAGE_FOLDER } =
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The KVM gate below picks the tests to run before any runs, and needs the checkout's image folder.
  await Effect.runPromise(
    Effect.gen(function* () {
      const files = yield* vmHostFiles.pipe(Effect.orElseSucceed(() => TEST_VM_HOST_FILES));
      const folder = yield* currentImageDirectory("/").pipe(
        Effect.provideService(VmHostFilesSource, Effect.succeed(files)),
      );
      return { HOST_FILES: files, IMAGE_FOLDER: NodePath.basename(folder) };
    }).pipe(Effect.provide([NodeServices.layer, Digest.layerWebCrypto])),
  );
const IMAGE = NodePath.join(
  process.env.T3_VM_TEST_IMAGES ?? NodePath.join(NodeOS.homedir(), ".f10", "vm", "images"),
  IMAGE_FOLDER,
);
const hasKvmAndImages = (() => {
  try {
    NodeFS.accessSync("/dev/kvm", NodeFS.constants.R_OK | NodeFS.constants.W_OK);
    for (const file of ["rootfs.ext4", "vmlinux", "firecracker"]) {
      NodeFS.accessSync(NodePath.join(IMAGE, file), NodeFS.constants.R_OK);
    }
    const runtimeDir = process.env.XDG_RUNTIME_DIR;
    NodeFS.accessSync(`${runtimeDir}/systemd/private`);
    return NodeFS.statSync(IMAGE).dev === NodeFS.statSync(NodeOS.tmpdir()).dev;
  } catch {
    return false;
  }
})();

/** A user manager that holds `loaded` units and records what it is asked. */
const fakeUnits = (
  loaded: ReadonlyArray<string>,
  /** Called as a transient unit starts, with what the server set up for it. */
  onTransient?: (unit: SystemdUnits.TransientUnit) => void,
) => {
  const units = new Set(loaded);
  const stopped: Array<string> = [];
  const calls: Array<string> = [];
  const transients: Array<SystemdUnits.TransientUnit> = [];
  const shape: SystemdUnits.SystemdUnitsShape = {
    // Recorded, then failed: no Firecracker runs.
    startTransient: (name, unit) =>
      Effect.suspend(() => {
        calls.push(`startTransient ${name}`);
        transients.push(unit);
        onTransient?.(unit);
        return Effect.fail(
          new SystemdUnits.SystemdJobError({
            method: "StartTransientUnit",
            unit: name,
            result: "failed",
          }),
        );
      }),
    stop: (name) =>
      Effect.sync(() => {
        calls.push(`stop ${name}`);
        stopped.push(name);
        units.delete(name);
      }),
    list: () => Effect.sync(() => Array.from(units, (name) => ({ name, activeState: "active" }))),
    read: (name) =>
      Effect.sync(() =>
        units.has(name)
          ? { mainPid: 2, activeState: "active", result: "success", execMainStatus: 0 }
          : undefined,
      ),
    watch: () => Effect.succeed(Stream.never),
  };
  return {
    stopped,
    calls,
    transients,
    shape,
    layer: Layer.succeed(SystemdUnits.SystemdUnits, shape),
  };
};

/** A root-installed launcher in `baseDir`, owned by the test's own user. */
const launcherHostIn = (baseDir: string) => ({
  systemLauncher: NodePath.join(baseDir, "system-launcher"),
  systemOwner: uid,
  slotMap: NodePath.join(baseDir, "slot-map"),
});

/** Runs a check here, for a test whose user manager is fake; no fence is in the way. */
const directCommand: typeof HostCommand.Service = {
  run: (commands, input) =>
    Effect.sync(() => {
      let answer: LauncherRun = { type: "exited", code: 0, stdout: "" };
      for (const [program = "", ...args] of commands) {
        const ran = NodeChildProcess.spawnSync(
          program,
          args.map((value) => value.replace(INPUT_FILE, "-")),
          { input: input ?? "", encoding: "utf8", env: {} },
        );
        answer = { type: "exited", code: ran.status, stdout: ran.stdout };
        if (ran.status !== 0) break;
      }
      return answer;
    }),
};

const vmDirectories = new Map<string, string>();
/**
 * A rootless VM's directory once it exists, at the level the host gave it: `threads/<thread>`
 * contained, its slot isolated. Kept once found, so it still names the directory after a delete.
 */
const vmDirectory = (baseDir: string, vmId: string) => {
  const key = `${baseDir}\0${vmId}`;
  const known = vmDirectories.get(key);
  if (known !== undefined) return known;
  const contained = NodePath.join(baseDir, "vm", "threads", vmId);
  const map = NodePath.join(launcherHostIn(baseDir).slotMap, SLOT_MAP_FILE);
  const id = shortHash(`${NodePath.join(baseDir, "userdata")}\0${vmId}`);
  const slot = NodeFS.existsSync(map)
    ? JSON.parse(NodeFS.readFileSync(map, "utf8")).slots[id]?.slot
    : undefined;
  const directory =
    typeof slot === "number" ? NodePath.join(baseDir, "vm", "slots", formatSlot(slot)) : contained;
  vmDirectories.set(key, directory);
  return directory;
};

/** Firecracker's pid at or below `pid`: rootless units' MainPID is the launcher's, isolated. */
const firecrackerAt = (pid: number): number | undefined => {
  if (NodeFS.readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "firecracker") return pid;
  const children = NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
    .trim()
    .split(/\s+/u)
    .filter((child) => child !== "");
  for (const child of children) {
    const found = firecrackerAt(Number(child));
    if (found !== undefined) return found;
  }
  return undefined;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Prints "<status> <body>" or "error <code>" for each URL; count_tokens gets a POST.
const GUEST_FETCH = `
for (const url of process.argv.slice(1)) {
  const init = url.endsWith("count_tokens")
    ? { method: "POST", headers: { "x-api-key": "placeholder" }, body: "{}" }
    : undefined;
  try {
    const response = await fetch(url, init);
    console.log(response.status, (await response.text()).trim());
  } catch (error) {
    console.log("error", error.cause?.code ?? error.message);
  }
}
`;
const PROVIDER_URL = "http://api.t3.internal/v1/messages/count_tokens";
const HOST_PATH = process.env.PATH ?? "/usr/bin:/bin";
const LAUNCHER_FIX = { type: "launcher-package", suite: "stable" } as const;

/** A project without an origin, whose own `main` a VM's disk is layered over. */
const repositoryAt = (gitDirectory: string): VmThreadRepository => ({
  gitDirectory,
  branch: "main",
  served: Effect.succeed({ directory: gitDirectory, commit: "refs/remotes/origin/main" }),
});

const buildRuntime = (input: {
  readonly baseDir: string;
  readonly idleTimeoutMinutes?: number;
  readonly shutdownLimit?: Duration.Duration | undefined;
  readonly onShutdownSave?: () => void;
  readonly memoryMib?: () => number;
  readonly proxy?: (connection: VmProxyConnection) => Effect.Effect<void>;
  readonly proxyCaMadeAt?: number | undefined;
  readonly repository?: (vmId: VmId) => Effect.Effect<VmThreadRepository | undefined>;
  readonly units?: Layer.Layer<SystemdUnits.SystemdUnits>;
  /**
   * A sandboxed server's host: units, slots, grants and the host's facts through this broker,
   * binaries there.
   */
  readonly broker?: {
    readonly socket: string;
    readonly binaries: string;
    readonly otherHome?: string;
  };
  readonly requireIsolation?: boolean;
  readonly imageGate?: Effect.Effect<
    Effect.Effect<void, { readonly message: string }> | undefined,
    { readonly message: string }
  >;
  readonly imageProgress?: Stream.Stream<number | undefined>;
  /** A packaged server's: the first start downloads the image. */
  readonly buildsMissingImage?: boolean;
  /** Drives the VM boots with for Claude and the user's Claude config. */
  readonly claude?: string;
  readonly userConfig?: string;
  readonly scope: Scope.Scope;
}) =>
  Effect.sync(() => {
    const images = NodePath.join(input.baseDir, "vm", "images");
    NodeFS.mkdirSync(images, { recursive: true });
    if (!NodeFS.existsSync(NodePath.join(images, IMAGE_FOLDER))) {
      NodeFS.symlinkSync(IMAGE, NodePath.join(images, IMAGE_FOLDER));
    }
  }).pipe(
    Effect.andThen(
      Layer.buildWithScope(
        FirecrackerVmRuntime.layer.pipe(
          Layer.provide(
            input.broker === undefined
              ? (input.units ?? SystemdUnits.layer)
              : Layer.mergeAll(
                  Layer.succeed(
                    SystemdUnits.SystemdUnits,
                    SystemdUnits.makeBrokerUnits(
                      makeVmBroker(Result.succeed(input.broker.socket)),
                      {
                        binaries: input.broker.binaries,
                        systemLauncher: launcherHostIn(input.baseDir).systemLauncher,
                        slotsDirectory: NodePath.join(input.baseDir, "vm", "slots"),
                      },
                    ),
                  ),
                  Layer.succeed(
                    VmSlotHost,
                    brokerSlotHost(makeVmBroker(Result.succeed(input.broker.socket))),
                  ),
                ),
          ),
          // Never the host's isolated slot map.
          Layer.provide(
            Layer.succeed(VmLauncherHost, {
              ...launcherHostIn(input.baseDir),
              binaries: input.broker?.binaries,
              broker: input.broker && {
                probe: probeBrokerHost(makeVmBroker(Result.succeed(input.broker.socket))),
                removeSetup: removeBrokerSetup(makeVmBroker(Result.succeed(input.broker.socket))),
                installBranch: Result.succeed("stable"),
                otherHome: input.broker.otherHome,
              },
            }),
          ),
          Layer.provide(
            Layer.succeed(VmRuntimeConfig, {
              baseDir: input.baseDir,
              stateDir: NodePath.join(input.baseDir, "userdata"),
              settings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS.vm,
                memoryMib: input.memoryMib?.() ?? 1024,
                idleTimeoutMinutes: input.idleTimeoutMinutes ?? 10,
                ...(input.requireIsolation === undefined
                  ? {}
                  : { vmRequireIsolation: input.requireIsolation }),
              })),
              ...(input.shutdownLimit === undefined ? {} : { shutdownLimit: input.shutdownLimit }),
              onShutdownSave: input.onShutdownSave ?? (() => {}),
            }),
          ),
          Layer.provide(
            input.units === undefined ? Layer.empty : Layer.succeed(HostCommand, directCommand),
          ),
          Layer.provide(Layer.succeed(VmProxyHandler, input.proxy)),
          Layer.provide(Layer.succeed(VmProxyCaMadeAt, input.proxyCaMadeAt ?? 0)),
          Layer.provide(
            Layer.succeed(VmRepositorySource, input.repository ?? (() => Effect.undefined)),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(VmClaudeSource, () => Effect.succeed(input.claude)),
              Layer.succeed(VmUserConfigSource, () => Effect.succeed(input.userConfig)),
            ),
          ),
          Layer.provide(Layer.succeed(VmHostFilesSource, Effect.succeed(HOST_FILES))),
          Layer.provide(
            Layer.succeed(VmImageGate, {
              buildsMissing: input.buildsMissingImage ?? false,
              wait: input.imageGate ?? Effect.undefined,
              progress: input.imageProgress ?? Stream.empty,
            }),
          ),
        ),
        input.scope,
      ),
    ),
    Effect.map((context) => Context.get(context, VmRuntime)),
  );

// Reads PTY output until it contains `expected`; the shell's echo arrives as it is typed.
const awaitOutput = (output: Queue.Queue<string>, expected: RegExp) =>
  Stream.fromQueue(output).pipe(
    Stream.scan(
      () => "",
      (seen: string, chunk) => seen + chunk,
    ),
    Stream.takeUntil((seen) => expected.test(seen)),
    Stream.runLast,
  );

// Starts a process the agent leaves behind and returns its pid, which pgrep could miss until it execs.
const startDetached = (handle: VmHandle, command: string) =>
  handle
    .exec({ command: ["sh", "-c", `setsid ${command} >/dev/null 2>&1 </dev/null & echo $!`] })
    .pipe(
      Effect.map((result) => {
        const pid = result.stdout.trim();
        assert.match(pid, /^\d+$/u);
        return pid;
      }),
    );

describe("FirecrackerVmRuntime", () => {
  it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "stops VMs a dead server left behind when it starts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-reap-" });
        const orphan = "f10-vm-00000000000000aa.service";
        const live = "f10-vm-00000000000000bb.service";
        // No record names it: another T3 home's VM.
        const foreign = "f10-vm-00000000000000cc.service";
        const record = (thread: string) => path.join(baseDir, "vm", "threads", thread, RECORD_FILE);
        const other = yield* spawner.spawn(ChildProcess.make("sleep", ["1000"]));
        const otherStart = yield* processIdentity(other.pid);
        assert.isDefined(otherStart);
        for (const [thread, unit, owner] of [
          ["orphan", orphan, { pid: 999_999_999, startTime: "gone" }],
          ["live", live, { pid: other.pid, startTime: otherStart ?? "" }],
        ] as const) {
          yield* fs.makeDirectory(path.dirname(record(thread)), { recursive: true });
          yield* writeRecord(record(thread), {
            version: 2,
            stateDir: path.join(baseDir, "userdata"),
            owner,
            unit,
          });
        }
        const units = fakeUnits([orphan, live, foreign]);

        // Closed even when an assertion fails, so no VM outlives the test.
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        yield* buildRuntime({ baseDir, scope, units: units.layer });

        assert.deepEqual(units.stopped, [orphan]);
        assert.isFalse(yield* fs.exists(record("orphan")));
        assert.isTrue(yield* fs.exists(record("live")));
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "in a sandboxed server, stops a dead server's VMs through the host VM broker",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-reap-" });
        const orphan = "f10-vm-00000000000000aa.service";
        const record = path.join(baseDir, "vm", "threads", "orphan", RECORD_FILE);
        yield* fs.makeDirectory(path.dirname(record), { recursive: true });
        yield* writeRecord(record, {
          version: 2,
          stateDir: path.join(baseDir, "userdata"),
          owner: { pid: 999_999_999, startTime: "gone" },
          unit: orphan,
        });
        const broker = yield* fakeBroker((request, { send }) => {
          switch (request.op) {
            case "list":
              return send({ type: "units", units: [{ name: orphan, activeState: "active" }] });
            case "slots":
              return send({ type: "slots", slots: [] });
            default:
              return send({ type: "done" });
          }
        });

        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        yield* buildRuntime({
          baseDir,
          scope,
          broker: { socket: broker.socket, binaries: path.join(baseDir, "app") },
        });

        assert.deepEqual(
          broker.requests.map(({ protocol: _, ...request }) => request),
          // The slots: the expiry sweep's, which knows the isolated VMs by them.
          [{ op: "list" }, { op: "stop", unit: orphan, wait: true }, { op: "slots" }],
        );
        assert.isFalse(yield* fs.exists(record));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "drops hibernated VMs older than 7 days and leftovers when it starts, unless they run or are unknown",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-expiry-" });
        const hibernate = Effect.fnUntraced(function* (thread: string, ageDays?: number) {
          const hibernation = path.join(baseDir, "vm", "threads", thread, "hibernation");
          yield* fs.makeDirectory(hibernation, { recursive: true });
          yield* fs.writeFileString(path.join(hibernation, "memory"), "memory");
          if (ageDays === undefined) return hibernation;
          const state = path.join(hibernation, "vmstate");
          yield* fs.writeFileString(state, "state");
          // In seconds, as Node reads a number.
          const time = (yield* Clock.currentTimeMillis) / 1000 - ageDays * 86_400;
          yield* fs.utimes(state, time, time);
          return hibernation;
        });
        const expired = yield* hibernate("expired", 8);
        const recent = yield* hibernate("recent", 6);
        const leftover = yield* hibernate("leftover");
        // No thread this server knows has this hashed name, so nothing can lock it.
        const unknown = yield* hibernate("id-0123456789abcdef");
        // Its record is all that says its VM is gone.
        const killed = yield* hibernate("id-0123456789abcdee");
        yield* writeRecord(path.join(path.dirname(killed), RECORD_FILE), {
          version: 2,
          stateDir: path.join(baseDir, "userdata"),
          owner: { pid: 999_999_999, startTime: "gone" },
          unit: "f10-vm-00000000000000ee.service",
        });
        // Another live server's VM: its record names a live owner and a running unit.
        const elsewhere = yield* hibernate("elsewhere", 8);
        const other = yield* spawner.spawn(ChildProcess.make("sleep", ["1000"]));
        const startTime = yield* processIdentity(other.pid);
        assert.isDefined(startTime);
        const unit = "f10-vm-00000000000000dd.service";
        yield* writeRecord(path.join(baseDir, "vm", "threads", "elsewhere", RECORD_FILE), {
          version: 2,
          stateDir: path.join(baseDir, "other-userdata"),
          owner: { pid: other.pid, startTime: startTime ?? "" },
          unit,
        });

        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        yield* buildRuntime({ baseDir, scope, units: fakeUnits([unit]).layer });

        assert.isFalse(yield* fs.exists(expired));
        assert.isTrue(yield* fs.exists(path.join(recent, "vmstate")));
        assert.isFalse(yield* fs.exists(leftover));
        assert.isTrue(yield* fs.exists(path.join(unknown, "memory")));
        assert.isFalse(yield* fs.exists(killed));
        assert.isTrue(yield* fs.exists(path.join(elsewhere, "vmstate")));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "drops an isolated VM's cut-short snapshot when it starts, unless the VM may still run",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-partial-" });
        const slots = path.join(baseDir, "vm", "slots");
        const unitOf = (slot: number) => `f10-vm-${String(slot).padStart(16, "0")}.service`;
        const deadOwner = { pid: 999_999_999, startTime: "gone" };
        const makeSlot = Effect.fnUntraced(function* (
          slot: number,
          options: { readonly complete?: true; readonly record?: true },
        ) {
          const directory = path.join(slots, formatSlot(slot));
          yield* fs.makeDirectory(path.join(directory, "hibernation"), { recursive: true });
          const state = options.complete ? "vmstate" : "vmstate.pending";
          for (const file of ["data.ext4", "hibernation/memory", `hibernation/${state}`]) {
            yield* fs.writeFileString(path.join(directory, file), file);
          }
          if (options.record) {
            yield* writeRecord(path.join(directory, RECORD_FILE), {
              version: 2,
              stateDir: path.join(baseDir, "userdata"),
              owner: deadOwner,
              unit: unitOf(slot),
            });
          }
        });
        yield* makeSlot(0, {});
        yield* makeSlot(1, { complete: true });
        yield* makeSlot(2, { record: true });
        yield* makeSlot(3, { complete: true, record: true });
        // Its unit runs without a record, as after a stop that failed.
        yield* makeSlot(4, {});
        // The slot map doesn't have it, so nobody knows its unit.
        yield* makeSlot(5, {});
        const mapDirectory = launcherHostIn(baseDir).slotMap;
        yield* fs.makeDirectory(mapDirectory, { recursive: true });
        yield* fs.writeFileString(
          path.join(mapDirectory, SLOT_MAP_FILE),
          JSON.stringify({
            version: 1,
            slots: Object.fromEntries(
              [0, 1, 2, 3, 4].map((slot) => [
                String(slot).padStart(16, "0"),
                { slot, slotsDirectory: slots },
              ]),
            ),
          }),
        );
        const units = fakeUnits([unitOf(2), unitOf(3), unitOf(4)]);

        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        yield* buildRuntime({ baseDir, scope, units: units.layer });

        const kept = yield* Effect.filter([0, 1, 2, 3, 4, 5], (slot) =>
          fs.exists(path.join(slots, formatSlot(slot), "hibernation", "memory")),
        );
        assert.deepEqual(kept, [1, 3, 4, 5]);
        for (const slot of [0, 1, 2, 3, 4, 5]) {
          assert.isTrue(yield* fs.exists(path.join(slots, formatSlot(slot), "data.ext4")));
        }
        assert.deepEqual(units.stopped, [unitOf(2), unitOf(3)]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "holds a start while the image is rebuilt, and fails it when the image can't be",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-runtime-" });
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const rebuilt = yield* Deferred.make<void>();
        const refuse = yield* Ref.make(false);
        const runtime = yield* buildRuntime({
          baseDir,
          scope,
          imageGate: Ref.get(refuse).pipe(
            Effect.flatMap((refused) =>
              refused
                ? Effect.fail({ message: "The VM image is out of date." })
                : Effect.succeed(Deferred.await(rebuilt)),
            ),
          ),
          imageProgress: Stream.make(undefined, 42),
        });
        const vmId = VmId.make("vm-image-gate-test");
        const states = yield* Queue.unbounded<VmState>();
        yield* runtime.state(vmId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const awaitState = (matches: (state: VmState) => boolean) =>
          Stream.fromQueue(states).pipe(Stream.takeUntil(matches), Stream.runDrain);

        // Nothing runs yet, so a caller that leaves takes its start along.
        const left = yield* runtime.ensure(vmId).pipe(Effect.forkScoped);
        yield* awaitState((state) => state.waitingFor === "image" && state.imageProgress === 42);
        yield* Fiber.interrupt(left);
        yield* runtime.stop(vmId);

        const start = yield* runtime.ensure(vmId).pipe(Effect.flip, Effect.forkScoped);
        yield* awaitState((state) => state.waitingFor === "image" && state.imageProgress === 42);
        yield* Deferred.succeed(rebuilt, undefined);
        // The boot goes on once the image is current: here as far as the disk, which needs a repository.
        const booted = yield* Fiber.join(start);
        assert.equal(booted._tag === "VmBootError" ? booted.stage : booted._tag, "disk");

        yield* Ref.set(refuse, true);
        const refused = yield* Effect.flip(runtime.ensure(vmId));
        assert.equal(refused.message, "The VM image is out of date.");
        yield* awaitState((state) => state.failure?.message === "The VM image is out of date.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "lays the user's Claude config over the agent's, where the guest can't change it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-user-config-" });
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        for (const args of [
          ["init", "-q", "-b", "main", project],
          ["-C", project, "commit", "-q", "--allow-empty", "-m", "init"],
        ]) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        }
        // The user config drive's place comes after a Claude drive, which any squashfs stands in for.
        const claudeContents = path.join(baseDir, "claude-contents");
        yield* fs.makeDirectory(claudeContents);
        yield* fs.writeFileString(path.join(claudeContents, "claude"), "#!/bin/sh\n");
        const claude = path.join(baseDir, "claude.sqfs");
        const squashed = yield* spawner.exitCode(
          ChildProcess.make("mksquashfs", [claudeContents, claude, "-all-root", "-no-progress"]),
        );
        assert.equal(squashed, 0);
        const config = path.join(baseDir, ".claude");
        const plugin = path.join(config, "plugins", "cache", "market", "tool", "1.0.0");
        yield* fs.makeDirectory(path.join(config, "skills", "review"), { recursive: true });
        yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
        yield* fs.writeFileString(path.join(config, "CLAUDE.md"), "Be brief.\n");
        yield* fs.writeFileString(path.join(config, "skills", "review", "SKILL.md"), "review\n");
        yield* fs.writeFileString(path.join(plugin, ".claude-plugin", "plugin.json"), "{}\n");
        yield* fs.writeFileString(
          path.join(config, "settings.json"),
          JSON.stringify({ enabledPlugins: { "tool@market": true } }),
        );
        yield* fs.writeFileString(
          path.join(config, "plugins", "installed_plugins.json"),
          JSON.stringify({ plugins: { "tool@market": [{ scope: "user", installPath: plugin }] } }),
        );
        const drives = yield* makeUserConfigDrives({
          directory: path.join(baseDir, "vm", "claude"),
          searchPath: HOST_PATH,
        });
        const userConfig = yield* drives.ensure(config);
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const runtime = yield* buildRuntime({
          baseDir,
          scope,
          repository: () => Effect.succeed(repositoryAt(path.join(project, ".git"))),
          claude,
          ...(userConfig === undefined ? {} : { userConfig }),
        });
        const handle = yield* runtime.ensure(VmId.make("vm-user-config-test"));

        const result = yield* handle.exec({
          command: [
            "sh",
            "-c",
            [
              "cat /home/agent/.claude/CLAUDE.md",
              "cat /home/agent/.claude/skills/review/SKILL.md",
              "ls /opt/claude-user/plugins/tool@market/.claude-plugin",
              "echo changed > /home/agent/.claude/CLAUDE.md || echo refused",
              "touch /home/agent/.claude/skills/new || echo refused",
              "umount /home/agent/.claude/skills || echo refused",
              // Claude's own state beside them stays writable.
              "mkdir -p /home/agent/.claude/projects && echo writable",
            ].join("; "),
          ],
        });
        assert.deepStrictEqual(result.stdout.trim().split("\n"), [
          "Be brief.",
          "review",
          "plugin.json",
          "refused",
          "refused",
          "refused",
          "writable",
        ]);
        yield* Scope.close(scope, Exit.void);
        yield* fs.remove(path.join(baseDir, "vm"), { recursive: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "hibernates every VM when the runtime stops, in use or not, unless out of time",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-shutdown-" });
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        for (const args of [
          ["init", "-q", "-b", "main", project],
          ["-C", project, "commit", "-q", "--allow-empty", "-m", "init"],
        ]) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        }
        const logs = yield* Queue.unbounded<string>();
        const awaitLog = (prefixes: ReadonlyArray<string>): Effect.Effect<string> =>
          Queue.take(logs).pipe(
            Effect.filterOrElse(
              (line) => prefixes.some((prefix) => line.startsWith(prefix)),
              () => awaitLog(prefixes),
            ),
          );
        const logger = Logger.make(({ message }) => {
          const [text] = Array.isArray(message) ? message : [message];
          if (typeof text === "string") Queue.offerUnsafe(logs, text);
        });
        const vmId = VmId.make("vm-shutdown-test");
        const hibernation = () => path.join(vmDirectory(baseDir, vmId), "hibernation");
        let saves = 0;
        const lost = yield* Queue.unbounded<string>();
        const start = (shutdownLimit?: Duration.Duration, proxyCaMadeAt?: number) =>
          Effect.gen(function* () {
            const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
              Scope.close(scope, Exit.void),
            );
            const runtime = yield* buildRuntime({
              baseDir,
              scope,
              shutdownLimit,
              proxyCaMadeAt,
              onShutdownSave: () => (saves += 1),
              repository: () => Effect.succeed(repositoryAt(path.join(project, ".git"))),
            });
            yield* runtime.freshStarts.pipe(
              Stream.runForEach(({ cause }) => Queue.offer(lost, cause)),
              Effect.forkScoped({ startImmediately: true }),
            );
            return { scope, runtime, handle: yield* runtime.ensure(vmId) };
          });
        const sleeper = (handle: VmHandle, command = "sleep 9999") =>
          handle
            .exec({ command: ["pgrep", "-x", "-f", command] })
            .pipe(Effect.map((result) => result.stdout.trim()));
        const stopped = ["Stopped VMs", "Could not hibernate", "Could not keep", "No room"];
        const restoring = ["Restored", "Could not restore", "Booting a hibernated"];

        yield* Effect.gen(function* () {
          const first = yield* start();
          const pid = yield* startDetached(first.handle, "sleep 9999");
          // An open session, which would keep an idle VM running; the server stop ends it.
          const session = yield* first.handle.spawn({
            command: ["sh", "-c", "echo $$ && exec sleep 7777"],
          });
          const sessionPid = yield* session.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          assert.match(sessionPid, /^\d+$/u);
          yield* Scope.close(first.scope, Exit.void);
          assert.equal(yield* awaitLog(stopped), "Stopped VMs with the server");
          assert.equal(saves, 1);
          assert.isTrue(yield* fs.exists(path.join(hibernation(), "vmstate")));
          const late = yield* first.runtime.ensure(vmId).pipe(Effect.flip);
          assert.equal(late.message, "The server is stopping.");

          const second = yield* start(Duration.zero);
          assert.equal(yield* awaitLog(restoring), "Restored a hibernated VM");
          assert.equal(yield* sleeper(second.handle), pid);
          const ended = yield* second.handle.exec({ command: ["kill", "-0", sessionPid] });
          assert.notEqual(ended.exitCode, 0);
          // Out of time, the VM stops and its unfinished snapshot is dropped.
          yield* Scope.close(second.scope, Exit.void);
          assert.equal(yield* awaitLog(stopped), "Stopped VMs with the server");
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));

          assert.equal(yield* Queue.size(lost), 0);
          const third = yield* start();
          assert.equal(yield* sleeper(third.handle), "");
          assert.equal(yield* Queue.take(lost), "other");
          yield* startDetached(third.handle, "sleep 9999");
          yield* Scope.close(third.scope, Exit.void);
          assert.equal(yield* awaitLog(stopped), "Stopped VMs with the server");
          assert.isTrue(yield* fs.exists(path.join(hibernation(), "vmstate")));

          // Saved before the proxy's CA was made, the VM can't trust it and boots instead.
          const fourth = yield* start(Duration.zero, (yield* Clock.currentTimeMillis) + 1);
          assert.match(yield* awaitLog(restoring), /^Booting a hibernated VM/u);
          assert.equal(yield* sleeper(fourth.handle), "");
          yield* Scope.close(fourth.scope, Exit.void);
        }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
        yield* fs.remove(path.join(baseDir, "vm"), { recursive: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "hibernates an idle VM unless it is in use, and restores its diff snapshots once",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-hibernate-" });
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        for (const args of [
          ["init", "-q", "-b", "main", project],
          ["-C", project, "commit", "-q", "--allow-empty", "-m", "init"],
        ]) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        }
        const logs = yield* Queue.unbounded<string>();
        // One line at a time: a batch taken from the queue would drop lines after the match.
        const awaitLog = (prefixes: ReadonlyArray<string>): Effect.Effect<string> =>
          Queue.take(logs).pipe(
            Effect.filterOrElse(
              (line) => prefixes.some((prefix) => line.startsWith(prefix)),
              () => awaitLog(prefixes),
            ),
          );
        const logger = Logger.make(({ message }) => {
          const [text] = Array.isArray(message) ? message : [message];
          if (typeof text === "string") Queue.offerUnsafe(logs, text);
        });
        // The proxy holds each guest connection that asks it to open until released, and turns
        // away the rest: held, the boot's CA fetch would outlast the boot timeout.
        const connected = yield* Queue.unbounded<void>();
        const release = yield* Deferred.make<void>();
        let memoryMib = 512;

        yield* Effect.gen(function* () {
          const runtime = yield* buildRuntime({
            baseDir,
            scope,
            idleTimeoutMinutes: 0.02,
            memoryMib: () => memoryMib,
            proxy: ({ socket }) =>
              Effect.gen(function* () {
                const { pull } = yield* socket.reader;
                const { write } = yield* socket.writer;
                const [first] = yield* pull;
                const text = typeof first === "string" ? first : decoder.decode(first);
                if (!text.startsWith("hold")) {
                  return yield* write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
                }
                yield* Queue.offer(connected, undefined);
                yield* Deferred.await(release);
              }).pipe(Effect.scoped, Effect.ignore),
            repository: () => Effect.succeed(repositoryAt(path.join(project, ".git"))),
          });
          const vmId = VmId.make("vm-hibernate-test");
          // Isolated, the launcher makes the folder on each start: its snapshot files tell.
          const hibernation = () => path.join(vmDirectory(baseDir, vmId), "hibernation");
          const vmstate = () => path.join(hibernation(), "vmstate");
          const memory = () => path.join(hibernation(), "memory");
          const states = yield* Queue.unbounded<string>();
          yield* runtime.state(vmId).pipe(
            Stream.runForEach((state) =>
              Queue.offer(states, state.hibernated === true ? "hibernated" : state.status),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          const awaitState = (status: string) =>
            Stream.fromQueue(states).pipe(
              Stream.takeUntil((next) => next === status),
              Stream.runDrain,
            );
          const sleeper = (handle: VmHandle, command = "sleep 9999") =>
            handle
              .exec({ command: ["pgrep", "-x", "-f", command] })
              .pipe(Effect.map((result) => result.stdout.trim()));
          // Lives only in the guest's memory, so it survives only through the snapshots.
          const blobSum = (handle: VmHandle) =>
            handle
              .exec({ command: ["sha256sum", "/dev/shm/blob"] })
              .pipe(Effect.map((result) => result.stdout));

          const lost = yield* Queue.unbounded<string>();
          yield* runtime.freshStarts.pipe(
            Stream.runForEach(({ cause }) => Queue.offer(lost, cause)),
            Effect.forkScoped({ startImmediately: true }),
          );

          const booted = yield* runtime.ensure(vmId);
          // A detached process the agent leaves behind, and a connection a guest process holds
          // to the host.
          const pid = yield* startDetached(booted, "sleep 9999");
          yield* startDetached(
            booted,
            "bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128; echo hold >&3; cat <&3'",
          );
          yield* Queue.take(connected);
          assert.equal(
            yield* awaitLog(["Kept an idle VM running", "Hibernated"]),
            "Kept an idle VM running: it has open sessions or connections",
          );
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));

          // Once the connection closes, the VM hibernates and its next start restores it.
          yield* Deferred.succeed(release, undefined);
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          assert.isTrue(yield* fs.exists(vmstate()));
          // A diff after a cold boot holds only the pages the guest touched.
          const info = yield* fs.stat(memory());
          assert.isBelow(Number(Option.getOrThrow(info.blocks)) * 512, Number(info.size) / 2);
          // The guest's clock stands still while hibernated, so the restore steps it to the host's
          // before the first command can read it.
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the host's time passing while hibernated is what the guest's clock must catch up with.
          yield* Effect.sleep("1 second");
          const restored = yield* runtime.ensure(vmId);
          assert.equal(yield* awaitLog(["Restored", "Could not"]), "Restored a hibernated VM");
          yield* awaitState("running");
          const before = yield* Clock.currentTimeMillis;
          const clock = yield* restored.exec({ command: ["date", "+%s%3N"] });
          const after = yield* Clock.currentTimeMillis;
          const guestMs = Number(clock.stdout);
          assert.isAtLeast(guestMs, before - 100, "the guest's clock stayed behind the host's");
          assert.isAtMost(guestMs, after + 100);
          // By now an agent spinning on the clock device has used over 250 of these 10 ms ticks, and
          // an idle one a few (65 on an overloaded host).
          const ticks = yield* restored.exec({
            command: ["sh", "-c", "cut -d ' ' -f 14,15 /proc/$(pgrep -x t3-vm-agent)/stat"],
          });
          const [user, system] = ticks.stdout.trim().split(" ").map(Number);
          assert.isBelow(user! + system!, 150, "the idle guest agent used the CPU");
          const oomScores = yield* restored.exec({
            command: [
              "sh",
              "-c",
              "cat /proc/$(pgrep -x t3-vm-agent)/oom_score_adj /proc/self/oom_score_adj; echo -1 2>/dev/null >/proc/self/oom_score_adj || echo kept",
            ],
          });
          assert.equal(oomScores.stdout, "-1000\n0\nkept\n");
          assert.isFalse(restored.createdDisk);
          assert.isFalse(yield* fs.exists(vmstate()));
          assert.isTrue(yield* fs.exists(memory()));
          assert.equal(yield* sleeper(restored), pid);
          const stale = yield* booted.exec({ command: ["true"] }).pipe(Effect.flip);
          assert.equal(stale._tag, "VmNotRunningError");

          // What the restored guest changes reaches the next diff, written into the loaded file.
          const changed = yield* restored.exec({
            command: ["sh", "-c", "head -c 4M /dev/urandom > /dev/shm/blob"],
          });
          assert.equal(changed.exitCode, 0, changed.stderr);
          const blob = yield* blobSum(restored);
          const second = yield* startDetached(restored, "sleep 8888");

          // A request during the snapshot waits for it; the VM then resumes and keeps `memory`.
          yield* awaitLog(["Snapshotting a VM"]);
          const during = yield* restored.exec({ command: ["echo", "awake"] });
          assert.deepEqual([during.exitCode, during.stdout], [0, "awake\n"]);
          assert.equal(
            yield* awaitLog(["Kept an idle VM running", "Hibernated"]),
            "Kept an idle VM running: it has open sessions or connections",
          );
          assert.isFalse(yield* fs.exists(vmstate()));
          assert.isFalse(yield* fs.exists(`${vmstate()}.pending`));
          assert.isTrue(yield* fs.exists(memory()));
          assert.equal(yield* sleeper(restored), pid);
          // Dirtied only after the kept snapshot, so only the final diff carries it.
          const late = yield* restored.exec({ command: ["sh", "-c", "echo late > /dev/shm/late"] });
          assert.equal(late.exitCode, 0, late.stderr);

          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          const again = yield* runtime.ensure(vmId);
          assert.equal(yield* awaitLog(["Restored", "Could not"]), "Restored a hibernated VM");
          assert.equal(yield* sleeper(again), pid);
          assert.equal(yield* sleeper(again, "sleep 8888"), second);
          assert.equal(yield* blobSum(again), blob);
          assert.equal((yield* again.exec({ command: ["cat", "/dev/shm/late"] })).stdout, "late\n");

          // A caller that leaves once the resume has dropped the snapshot doesn't take the VM along,
          // and doesn't keep it awake.
          for (const options of [{ needs: "memory" }, undefined] as const) {
            assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
            yield* awaitState("hibernated");
            const reader = yield* runtime.ensure(vmId, options).pipe(Effect.forkScoped);
            yield* fs
              .exists(vmstate())
              .pipe(
                Effect.repeat({ while: (kept) => kept }),
                Effect.andThen(Fiber.interrupt(reader)),
              );
            assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
            yield* awaitState("hibernated");
            const kept = yield* runtime.ensure(vmId, { needs: "memory" });
            assert.equal(yield* sleeper(kept), pid);
          }

          // A stop (Stop VM, Force stop) drops what a hibernated VM kept.
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          yield* runtime.stop(vmId);
          yield* awaitState("stopped");
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));
          const onlyAwake = runtime.ensure(vmId, { needs: "memory" }).pipe(
            Effect.flip,
            Effect.map((error) => error._tag),
          );
          assert.equal(yield* onlyAwake, "VmNotRunningError");
          const fresh = yield* runtime.ensure(vmId);
          assert.equal(yield* sleeper(fresh), "");

          // A snapshot that won't load is dropped for a cold boot.
          yield* startDetached(fresh, "sleep 9999");
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          yield* fs.writeFileString(path.join(hibernation(), "vmstate"), "not a snapshot");
          const rebooted = yield* runtime.ensure(vmId);
          assert.equal(
            yield* awaitLog(["Restored", "Could not"]),
            "Could not restore a hibernated VM; booting it instead",
          );
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));
          assert.equal(yield* sleeper(rebooted), "");

          // Without a cold boot to fall back on, it stays stopped.
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          yield* fs.writeFileString(path.join(hibernation(), "vmstate"), "not a snapshot");
          assert.equal(yield* onlyAwake, "VmNotRunningError");
          assert.equal(yield* awaitLog(["Could not"]), "Could not restore a hibernated VM");
          yield* awaitState("stopped");
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));
          const recovered = yield* runtime.ensure(vmId);

          // A snapshot of a VM sized otherwise than a cold boot would be is dropped unused.
          yield* startDetached(recovered, "sleep 9999");
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");
          yield* awaitState("hibernated");
          assert.isTrue(yield* fs.exists(path.join(hibernation(), "inputs")));
          memoryMib = 640;
          assert.equal(yield* onlyAwake, "VmNotRunningError");
          assert.isTrue(yield* fs.exists(path.join(hibernation(), "memory")));
          const resized = yield* runtime.ensure(vmId);
          assert.equal(
            yield* awaitLog(["Restored", "Could not", "Booting a hibernated VM"]),
            "Booting a hibernated VM instead of restoring it: its inputs changed",
          );
          assert.isFalse(yield* fs.exists(path.join(hibernation(), "memory")));
          assert.equal(yield* sleeper(resized), "");
          // The two boots that lost a sleeper: no restore, first boot, start after a stop, or boot
          // of a VM that hibernated with nothing running.
          assert.deepEqual(yield* Queue.takeN(lost, 2), ["other", "other"]);
          assert.equal(yield* Queue.size(lost), 0);
        }).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
        yield* Scope.close(scope, Exit.void);
        yield* fs.remove(path.join(baseDir, "vm"), { recursive: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "keeps a persistent process across hibernations, restoring the VM when it is written to",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-persistent-" });
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        for (const args of [
          ["init", "-q", "-b", "main", project],
          ["-C", project, "commit", "-q", "--allow-empty", "-m", "init"],
        ]) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        }
        const logs = yield* Queue.unbounded<string>();
        const awaitLog = (prefixes: ReadonlyArray<string>): Effect.Effect<string> =>
          Queue.take(logs).pipe(
            Effect.filterOrElse(
              (line) => prefixes.some((prefix) => line.startsWith(prefix)),
              () => awaitLog(prefixes),
            ),
          );
        const logger = Logger.make(({ message }) => {
          const [text] = Array.isArray(message) ? message : [message];
          if (typeof text === "string") Queue.offerUnsafe(logs, text);
        });
        // A resume removes `vmstate` just before it talks to the guest. From there this stands
        // between it and the agent, and swallows what asks to attach.
        let silenceAttach = false;
        const asked = yield* Deferred.make<void>();
        const silentAgent = (vmstate: string) =>
          Effect.gen(function* () {
            const vsock = path.join(path.dirname(vmstate), "..", "run", "v.sock");
            yield* fs.rename(vsock, `${vsock}.agent`);
            const server = NodeNet.createServer((client) => {
              const guest = NodeNet.connect(`${vsock}.agent`);
              client.on("data", (data) => {
                if (data[0] === 7) Deferred.doneUnsafe(asked, Exit.void);
                else guest.write(data);
              });
              guest.on("data", (data) => client.write(data));
              for (const [end, other] of [
                [client, guest],
                [guest, client],
              ] as const) {
                end.on("error", () => {});
                end.on("close", () => other.destroy());
              }
            });
            yield* Effect.callback<void>((resume) => {
              server.listen(vsock, () => resume(Effect.void));
            });
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => server.close()),
            );
          });

        yield* Effect.gen(function* () {
          const runtime = yield* buildRuntime({
            baseDir,
            scope,
            memoryMib: () => 512,
            repository: () => Effect.succeed(repositoryAt(path.join(project, ".git"))),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              remove: (file, options) =>
                silenceAttach && path.basename(file) === "vmstate"
                  ? silentAgent(file).pipe(Effect.andThen(fs.remove(file, options)))
                  : fs.remove(file, options),
            }),
          );
          const vmId = VmId.make("vm-persistent-test");
          const handle = yield* runtime.ensure(vmId);
          const process = yield* handle.spawnPersistent({
            command: ["sh", "-c", 'echo "pid $$"; while read line; do echo "got $line"; done'],
          });
          const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
          yield* Stream.fromQueue(input).pipe(Stream.run(process.stdin), Effect.forkScoped);
          const output = yield* Queue.unbounded<string>();
          yield* process.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach((text) => Queue.offer(output, text)),
            Effect.forkScoped,
          );
          const send = (line: string) => Queue.offer(input, encoder.encode(`${line}\n`));

          yield* send("one");
          const first = Option.getOrThrow(yield* awaitOutput(output, /got one\n/));
          const pid = /pid (\d+)/.exec(first)?.[1];
          assert.isDefined(pid);

          // Idle, it holds the VM no longer, and the VM hibernates straight away.
          yield* process.idle;
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");

          // A write restores the VM without holding it, and the same process answers it.
          yield* send("two");
          assert.equal(yield* awaitLog(["Restored", "Could not"]), "Restored a hibernated VM");
          const second = Option.getOrThrow(yield* awaitOutput(output, /got two\n/));
          assert.notInclude(second, "pid");
          const restored = yield* runtime.ensure(vmId);
          const alive = yield* restored.exec({ command: ["kill", "-0", pid!] });
          assert.equal(alive.exitCode, 0);

          // A wake holds the VM until the next idle.
          assert.isTrue(yield* process.wake);
          yield* process.idle;
          assert.equal(yield* awaitLog(["Hibernated", "Could not"]), "Hibernated an idle VM");

          // An agent that answers the restore's ping but no attach loses the process, and keeps
          // neither a stop nor a delete waiting.
          silenceAttach = true;
          const reader = yield* runtime.ensure(vmId).pipe(Effect.forkScoped);
          yield* Deferred.await(asked);
          yield* Effect.all([runtime.stop(vmId), runtime.delete(vmId)], {
            concurrency: "unbounded",
          });
          yield* Fiber.join(reader);
          assert.equal(
            yield* awaitLog(["Could not"]),
            "Could not reattach a process after a restore",
          );
          assert.equal(yield* process.exitCode, 255);
          assert.isFalse(yield* process.wake);
        }).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
          Effect.scoped,
        );
        yield* Scope.close(scope, Exit.void);
        yield* fs.remove(path.join(baseDir, "vm"), { recursive: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasKvmAndImages)(
    "boots a VM, runs guest commands and keeps its disk across a stop",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-runtime-" });
        // Closed even when an assertion fails, so no VM outlives the test.
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const vmId = VmId.make("vm-runtime-test");
        const upstream = yield* fakeUpstream(() => ({
          status: 200,
          chunks: ['{"input_tokens":1}'],
        }));
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        for (const args of [
          ["init", "-q", "-b", "main", project],
          ["-C", project, "commit", "-q", "--allow-empty", "-m", "init"],
          ["-C", project, "branch", "t3/vm"],
        ]) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        }
        const proxy = yield* VmProxy.make({
          thread: ownThread,
          policy: (forThread) =>
            Effect.succeed({
              allowlist: [],
              downloadHosts: [],
              credentials: [],
              providerCredential: () =>
                Effect.succeed(
                  forThread === ThreadId.make(vmId)
                    ? { type: "apiKey", apiKey: "host-key" }
                    : undefined,
                ),
              git: {
                workspaceRoot: project,
                branch: "t3/vm",
                guestHasCommit: () => Effect.succeed(false),
              },
              mcp: () => Effect.undefined,
            }),
          providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
          hostEnv,
        });
        const blocked = yield* Queue.unbounded<VmProxy.VmBlockedRequest>();
        yield* proxy.blocked.pipe(
          Stream.runForEach((event) => Queue.offer(blocked, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const runtime = yield* buildRuntime({
          baseDir,
          scope,
          idleTimeoutMinutes: 0.1,
          proxy: proxy.handle,
          repository: proxy.repository,
        });
        const availability = yield* runtime.availability;
        assert.isTrue(availability.available);
        // Through the image folder's launcher, at the strongest level this host allows.
        assert.isDefined(availability.isolation?.level);

        const states = yield* Queue.unbounded<string>();
        yield* runtime.state(vmId).pipe(
          Stream.runForEach((state) =>
            Queue.offer(states, state.deleted === true ? "deleted" : state.status),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        const awaitState = (status: string) =>
          Stream.fromQueue(states).pipe(
            Stream.takeUntil((next) => next === status),
            Stream.runDrain,
          );
        yield* awaitState("absent");

        const vm = yield* runtime.ensure(vmId);
        assert.isTrue(vm.createdDisk);
        yield* awaitState("running");
        // Firecracker writes the guest's console to the file itself.
        const serialLog = path.join(vmDirectory(baseDir, vmId), "serial.log");
        assert.match(yield* fs.readFileString(serialLog), /\S/u);
        // The disk is an overlay over the project's layer, which its thread directory links.
        const layerLink = path.join(vmDirectory(baseDir, vmId), "layer.sqfs");
        assert.equal(Option.getOrUndefined((yield* fs.stat(layerLink)).nlink), 2n);
        const workspace = yield* vm.exec({
          command: ["sh", "-c", "stat -f -c %T /workspace; git rev-parse HEAD"],
        });
        const threadHead = yield* runGit(project, ["rev-parse", "refs/heads/t3/vm"], hostEnv);
        assert.deepEqual(workspace.stdout.trim().split("\n"), [
          "overlayfs",
          threadHead.stdout.trim(),
        ]);

        const id = yield* vm.exec({ command: ["id"] });
        assert.equal(id.exitCode, 0);
        assert.match(id.stdout, /^uid=1000\(agent\) gid=1000\(agent\)/u);
        // The guest's only way out: the proxy env (absolute-form) and port 80 (origin-form).
        const viaProxyEnv = yield* vm.exec({
          command: [
            "node",
            "--input-type=module",
            "-e",
            GUEST_FETCH,
            "http://example.com/",
            PROVIDER_URL,
          ],
          env: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:3128" },
        });
        assert.deepEqual(viaProxyEnv.stdout.trim().split("\n"), [
          "403 Blocked by T3 Code's VM network policy: example.com is not reachable from this VM thread.",
          '200 {"input_tokens":1}',
        ]);
        assert.deepEqual(yield* Queue.take(blocked), {
          threadId: ThreadId.make(vmId),
          hostname: "example.com",
          method: "GET",
        });
        const direct = yield* vm.exec({
          command: [
            "node",
            "--input-type=module",
            "-e",
            GUEST_FETCH,
            PROVIDER_URL,
            "http://example.com/",
          ],
        });
        assert.deepEqual(direct.stdout.trim().split("\n"), [
          '200 {"input_tokens":1}',
          "error EAI_AGAIN",
        ]);
        for (let sent = 0; sent < 2; sent += 1) {
          assert.equal((yield* Queue.take(upstream.requests)).headers["x-api-key"], "host-key");
        }

        // Even where the host's KVM would nest: only a host that does tells whether it is hidden.
        const nested = yield* vm.exec({
          command: ["sh", "-c", "grep -m1 -owE 'vmx|svm' /proc/cpuinfo || echo hidden"],
        });
        assert.equal(nested.stdout, "hidden\n");

        // The guest clones the project through git.t3.internal and pushes there.
        const cloned = yield* vm.exec({
          command: [
            "sh",
            "-c",
            `set -e; git clone -q ${VmProxy.VM_GIT_REMOTE_URL} repo; cd repo; git switch -q t3/vm; ` +
              "git -c user.name=agent -c user.email=agent@vm commit -q --allow-empty -m 'from the guest'; git rev-parse HEAD",
          ],
        });
        assert.equal(cloned.exitCode, 0, cloned.stderr);
        const pushed = yield* vm.exec({
          command: ["git", "push", "origin", "t3/vm"],
          cwd: "/workspace/repo",
        });
        assert.equal(pushed.exitCode, 0, pushed.stderr);
        assert.include(pushed.stderr, "which has no remote.");
        const landed = yield* runGit(project, ["rev-parse", "refs/heads/t3/vm"], hostEnv);
        assert.equal(landed.stdout, cloned.stdout);
        const refused = yield* vm.exec({
          command: ["git", "push", "origin", "HEAD:main"],
          cwd: "/workspace/repo",
        });
        assert.notEqual(refused.exitCode, 0);
        assert.include(refused.stderr, "main is checked out in the project folder");
        const environment = yield* vm.exec({
          command: ["sh", "-c", "pwd; env | sort"],
          env: { T3_PROBE: "it's here" },
          cwd: "/tmp",
        });
        assert.deepEqual(environment.stdout.trim().split("\n"), [
          "/tmp",
          "HOME=/home/agent",
          "LANG=C.UTF-8",
          "LOGNAME=agent",
          "PATH=/usr/local/bin:/usr/bin:/bin",
          "PWD=/tmp",
          "SHELL=/bin/bash",
          "T3_PROBE=it's here",
          "USER=agent",
        ]);

        const echoed = yield* Effect.scoped(
          Effect.gen(function* () {
            const cat = yield* vm.spawn({ command: ["cat"] });
            yield* Stream.run(Stream.make(encoder.encode("round trip\n")), cat.stdin);
            const stdout = yield* cat.stdout.pipe(Stream.decodeText(), Stream.mkString);
            return { stdout, exitCode: yield* cat.exitCode };
          }),
        );
        assert.deepEqual(echoed, { stdout: "round trip\n", exitCode: 0 });

        const killedExit = yield* Effect.scoped(
          Effect.gen(function* () {
            const sleeper = yield* vm.spawn({
              command: ["sh", "-c", "sleep 1000 & echo started; exec sleep 1001"],
            });
            yield* sleeper.stdout.pipe(Stream.decodeText(), Stream.take(1), Stream.runDrain);
            yield* sleeper.kill();
            return yield* sleeper.exitCode;
          }),
        );
        assert.notEqual(killedExit, 0);
        const leftovers = yield* vm.exec({ command: ["pgrep", "-c", "-x", "sleep"] });
        assert.equal(leftovers.stdout.trim(), "0");

        const ptyOutput = yield* Queue.unbounded<string>();
        const ptyExit = yield* Queue.unbounded<number>();
        const pty = yield* vm.openPty({ cols: 100, rows: 30 });
        pty.onData((data) => Queue.offerUnsafe(ptyOutput, data));
        pty.onExit((event) => Queue.offerUnsafe(ptyExit, event.exitCode));
        pty.write("stty size; tty\r");
        const firstSize = yield* awaitOutput(ptyOutput, /30 100\r\n\/dev\/pts\//u);
        assert.isTrue(Option.isSome(firstSize));
        pty.resize(120, 40);
        pty.write("stty size\r");
        yield* awaitOutput(ptyOutput, /40 120/u);
        // The host can't see the guest's processes, so the guest says when the shell runs one.
        pty.write('sleep 1000 & echo st""arted\r');
        yield* awaitOutput(ptyOutput, /started[^]*\$ $/u);
        assert.isTrue(yield* pty.hasRunningSubprocess ?? Effect.succeed(false));
        // The guest says too whether its terminal still reads whole lines, as it does under cat.
        const canonicalInput = pty.canonicalInput ?? Effect.undefined;
        assert.isFalse(yield* canonicalInput);
        pty.write('echo wait""ing; cat\r');
        yield* awaitOutput(ptyOutput, /waiting/u);
        assert.isTrue(yield* canonicalInput);
        pty.write("\u0004");
        pty.write("kill %1; exit\r");
        assert.equal(yield* Queue.take(ptyExit), 0);

        yield* vm.copyIn({ guestPath: "/workspace/sub/notes.txt", data: encoder.encode("kept") });
        const hostFile = path.join(baseDir, "session.jsonl");
        yield* fs.writeFileString(hostFile, '{"type":"user"}\n');
        yield* vm.copyIn({
          guestPath: "/home/agent/.claude/projects/-workspace/session.jsonl",
          hostPath: hostFile,
        });
        yield* vm.exec({
          command: [
            "sh",
            "-c",
            "ln -s /etc /home/agent/.claude/projects/etc && ln -s /etc/passwd /home/agent/.claude/passwd",
          ],
        });
        const mirror = path.join(baseDir, "mirror");
        const pulled = yield* vm.pull({ guestPath: "/home/agent/.claude", hostPath: mirror });
        assert.deepEqual(pulled, Option.some({ files: 1, bytes: 16 }));
        assert.equal(
          yield* fs.readFileString(path.join(mirror, "projects/-workspace/session.jsonl")),
          '{"type":"user"}\n',
        );
        assert.isFalse(yield* fs.exists(path.join(mirror, "projects/etc")));
        assert.isFalse(yield* fs.exists(path.join(mirror, "passwd")));
        yield* fs.symlink("/etc/hostname", path.join(mirror, "hostname"));
        yield* vm.copyInDirectory({ hostPath: mirror, guestPath: "/home/agent/restored" });
        const restored = yield* vm.exec({
          command: [
            "sh",
            "-c",
            'cat restored/projects/-workspace/session.jsonl; [ -L restored/hostname ] && echo "link kept"',
          ],
          cwd: "/home/agent",
        });
        assert.equal(restored.stdout, '{"type":"user"}\nlink kept\n');
        // Into one that is there, only what it lacks: a longer transcript there is the newer one.
        const merged = path.join(baseDir, "merged");
        yield* fs.makeDirectory(path.join(merged, "sub"), { recursive: true });
        for (const name of ["short.jsonl", "long.jsonl", "empty.json", "kept.json", "sub/new"]) {
          yield* fs.writeFileString(path.join(merged, name), "host");
        }
        yield* fs.writeFileString(path.join(merged, "unnamed"), "host");
        yield* vm.exec({
          command: [
            "sh",
            "-c",
            "mkdir merged; cd merged; printf gu > short.jsonl; printf guest > long.jsonl; : > empty.json; printf g > kept.json",
          ],
          cwd: "/home/agent",
        });
        yield* vm.copyInDirectory({
          hostPath: merged,
          guestPath: "/home/agent/merged",
          files: ["short.jsonl", "long.jsonl", "empty.json", "kept.json", "sub/new"],
        });
        const after = yield* vm.exec({
          command: ["sh", "-c", "grep -r . merged | sort; ls -d merged.t3-copy"],
          cwd: "/home/agent",
        });
        assert.equal(
          after.stdout,
          [
            "merged/empty.json:host",
            "merged/kept.json:g",
            "merged/long.jsonl:guest",
            "merged/short.jsonl:host",
            "merged/sub/new:host",
            "",
          ].join("\n"),
        );
        const missing = yield* vm.pull({ guestPath: "/home/agent/nowhere", hostPath: mirror });
        assert.isTrue(Option.isNone(missing));
        assert.isTrue(yield* fs.exists(path.join(mirror, "projects/-workspace/session.jsonl")));

        const diskMib = fs
          .stat(path.join(vmDirectory(baseDir, vmId), "data.ext4"))
          .pipe(Effect.map((info) => (Number(Option.getOrThrow(info.blocks)) * 512) / 1024 ** 2));
        const large = yield* vm.exec({
          command: ["sh", "-c", "head -c 128M /dev/urandom > /workspace/large && sync"],
        });
        assert.equal(large.exitCode, 0, large.stderr);
        const fullMib = yield* diskMib;
        assert.isAbove(fullMib, 128);
        yield* vm.exec({ command: ["rm", "/workspace/large"] });

        yield* runtime.stop(vmId);
        yield* awaitState("stopped");
        // The unmount finishes the discards, so what the guest deleted is no longer on the host.
        assert.isBelow(yield* diskMib, fullMib - 100);
        const stale = yield* vm.exec({ command: ["true"] }).pipe(Effect.flip);
        assert.equal(stale._tag, "VmNotRunningError");

        const again = yield* runtime.ensure(vmId);
        assert.isFalse(again.createdDisk);
        yield* awaitState("running");
        const kept = yield* again.exec({ command: ["cat", "/workspace/sub/notes.txt"] });
        assert.equal(kept.stdout, "kept");
        // A spawned process and its lease belong to the caller's scope (a Claude CLI's lifetime).
        yield* Effect.scoped(again.spawn({ command: ["sleep", "1002"] }));
        const ended = yield* again.exec({ command: ["pgrep", "-c", "-x", "sleep"] });
        assert.equal(ended.stdout.trim(), "0");
        // Nothing runs now, so the VM stops after the idle timeout.
        yield* awaitState("stopping");
        yield* awaitState("stopped");

        // Firecracker runs as a unit of the user manager, in the thread directory, over links to
        // its boot files.
        const directory = vmDirectory(baseDir, vmId);
        const record = path.join(directory, RECORD_FILE);
        yield* runtime.ensure(vmId);
        const running = yield* readRecord(record);
        assert.isTrue(Option.isSome(running));
        const units = yield* SystemdUnits.SystemdUnits;
        const unit = Option.isSome(running) ? running.value.unit : "";
        const state = yield* units.read(unit);
        assert.equal(state?.activeState, "active");
        const mainPid = state?.mainPid ?? 0;
        const firecrackerPid = firecrackerAt(mainPid);
        assert.isDefined(firecrackerPid);
        const firecracker = `/proc/${firecrackerPid}`;
        if (firecrackerPid === mainPid) {
          assert.equal(yield* fs.readLink(`${firecracker}/cwd`), directory);
          assert.equal(yield* fs.readFileString(`${firecracker}/environ`), "");
        } else {
          // Isolated: in its sandbox, as its slot's own uid.
          const status = yield* fs.readFileString(`${firecracker}/status`);
          assert.notMatch(status, new RegExp(`^Uid:\\s+${uid}\\s`, "mu"));
        }
        assert.equal(
          Option.getOrUndefined((yield* fs.stat(path.join(directory, "vmlinux"))).ino),
          Option.getOrUndefined((yield* fs.stat(path.join(IMAGE, "vmlinux"))).ino),
        );
        // What waits for a stop or a delete to finish must not undo it.
        const ensureError = (needs: "memory" | "disk") =>
          runtime.ensure(vmId, { needs }).pipe(
            Effect.flip,
            Effect.map((error) => error._tag),
          );
        const stopping = yield* Effect.forkChild(runtime.stop(vmId));
        yield* awaitState("stopping");
        assert.equal(yield* ensureError("memory"), "VmNotRunningError");
        yield* Fiber.join(stopping);
        yield* awaitState("stopped");
        assert.isFalse((yield* runtime.ensure(vmId, { needs: "disk" })).createdDisk);
        const deleting = yield* Effect.forkChild(runtime.delete(vmId));
        yield* awaitState("stopping");
        assert.deepEqual(
          yield* Effect.all([ensureError("memory"), ensureError("disk")], {
            concurrency: "unbounded",
          }),
          ["VmNotRunningError", "VmNotRunningError"],
        );
        yield* Fiber.join(deleting);
        // Only the marker that tells a deleted VM from one never made stays; a slot goes back.
        yield* awaitState("deleted");
        if (firecrackerPid === mainPid) {
          assert.deepEqual(yield* fs.readDirectory(directory), ["deleted"]);
        } else {
          assert.isFalse(yield* fs.exists(directory));
        }
        yield* runtime.delete(vmId, { forget: true });
        yield* awaitState("absent");
        assert.isFalse(yield* fs.exists(directory));
        // Unlinked, the newest layer stays for the next disk.
        const [layerStore] = yield* fs.readDirectory(path.join(baseDir, "vm", "layers"));
        const [layerFile] = yield* fs.readDirectory(
          path.join(baseDir, "vm", "layers", layerStore ?? ""),
        );
        const stored = path.join(baseDir, "vm", "layers", layerStore ?? "", layerFile ?? "");
        assert.equal(Option.getOrUndefined((yield* fs.stat(stored)).nlink), 1n);
        assert.isUndefined(yield* units.read(unit));

        // Closing the runtime stops the VMs it still runs.
        yield* runtime.ensure(vmId);
        assert.isDefined(yield* units.read(unit));
        yield* Scope.close(scope, Exit.void);
        assert.isUndefined(yield* units.read(unit));
        assert.isFalse(yield* fs.exists(record));
        yield* fs.remove(path.join(baseDir, "vm"), { recursive: true });
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, SystemdUnits.layer))),
  );
});

describe("FirecrackerVmRuntime project setup", () => {
  it.live.runIf(hasKvmAndImages)(
    "runs a project's setup in a VM of its own, as root, and its threads see what it installed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-setup-" });
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        const projectFile = path.join(project, ".f10code.yaml");
        const setupFile = (...run: ReadonlyArray<string>) =>
          `vmSetup:\n  copy: ["lock/**"]\n  run: |\n${run.map((line) => `    ${line}\n`).join("")}`;
        yield* fs.makeDirectory(path.join(project, "lock"), { recursive: true });
        yield* fs.writeFileString(path.join(project, "lock", "a"), "locked");
        yield* fs.writeFileString(path.join(project, "not-named"), "");
        yield* fs.writeFileString(
          projectFile,
          setupFile(
            // A deleted file and a replaced folder must stay so in the threads' overlay.
            "echo committed > /usr/local/share/t3-committed",
            "rm /usr/bin/yes",
            "rm -r /etc/skel; mkdir /etc/skel; touch /etc/skel/.only",
            // It replaces the system bundle, which must stay the link to T3 Code's.
            "update-ca-certificates >/dev/null",
          ),
        );
        const git = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
          const result = yield* runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", ...args],
            hostEnv,
          );
          assert.equal(result.exitCode, 0, result.stderr);
        });
        const origin = path.join(baseDir, "origin.git");
        yield* git("init", "-q", "-b", "main", project);
        yield* git("-C", project, "add", ".");
        yield* git("-C", project, "commit", "-q", "-m", "init");
        yield* git("init", "-q", "--bare", "-b", "main", origin);
        yield* git("-C", project, "push", "-q", origin, "main");
        // One branch on origin changes the setup, which nobody fetched yet. So does the project
        // folder's, which nobody pushed and no VM may run.
        for (const [branch, script] of [
          ["t3/vm-setup", "echo branch > /usr/local/share/t3-committed"],
          ["unpushed", "exit 1"],
        ] as const) {
          yield* git("-C", project, "switch", "-q", "-c", branch, "main");
          yield* fs.writeFileString(projectFile, setupFile(script));
          yield* git("-C", project, "commit", "-q", "-am", branch);
        }
        yield* git("-C", project, "push", "-q", origin, "t3/vm-setup");
        yield* git("-C", project, "remote", "add", "origin", origin);
        const branched = VmId.make("vm-setup-branch");
        const early = VmId.make("vm-setup-early");
        const branches = new Map([
          [branched, "t3/vm-setup"],
          [early, "t3/not-there-yet"],
        ]);
        const setupScripts = new Map<VmId, string>();
        const proxy = yield* VmProxy.make({
          thread: ownThread,
          policy: (threadId) =>
            Effect.succeed({
              allowlist: [],
              downloadHosts: [],
              credentials: [],
              providerCredential: () => Effect.undefined,
              git: {
                workspaceRoot: project,
                branch: branches.get(VmId.make(threadId)) ?? "main",
                guestHasCommit: () => Effect.succeed(false),
              },
              mcp: () => Effect.undefined,
              setup: {
                projectId: "project-vm",
                settings: { copy: [], run: setupScripts.get(VmId.make(threadId)) ?? "" },
              },
            }),
          hostEnv,
        });
        const runtimeIn = (scope: Scope.Scope) =>
          buildRuntime({
            baseDir,
            scope,
            proxy: proxy.handle,
            repository: proxy.repository,
          });
        const runtime = yield* runtimeIn(scope);

        const first = VmId.make("vm-setup-first");
        setupScripts.set(
          first,
          [
            "id -u > /opt/t3-setup-uid",
            "cat /usr/local/share/t3-committed lock/a > /opt/t3-saw",
            "find . -mindepth 1 | sort | tr '\\n' ' ' >> /opt/t3-saw",
            'mkdir -p "$HOME/.cache/store"',
            'echo from-setup > "$HOME/.cache/store/file"',
            "echo in-checkout > /workspace/from-setup",
            "curl -s -o /dev/null -w '%{http_code}\\n' http://git.t3.internal/ > /opt/t3-git-route",
          ].join("\n"),
        );
        const vm = yield* runtime.ensure(first);
        const seen = yield* vm.exec({
          command: [
            "sh",
            "-c",
            "cat /opt/t3-saw; echo; cat /opt/t3-setup-uid /opt/t3-git-route; " +
              "test -e /usr/bin/yes && echo yes-left; test -e /workspace/from-setup && echo checkout-changed; " +
              "touch /usr/t3-probe 2>/dev/null && echo root-writable; ls -A /etc/skel; stat -f -c %T /; " +
              "readlink /etc/ssl/certs/ca-certificates.crt; " +
              // The home is the setup's, the agent's to change, and what it holds takes no disk.
              "cd /home/agent; ls .bashrc; stat -c '%U %a' . .cache/store/file; " +
              "mv .cache/store .cache/moved && cat .cache/moved/file; " +
              "stat -f -c %T .; cat /proc/mounts | grep -c ' /mnt/home squashfs ro,'",
          ],
        });
        assert.deepEqual(seen.stdout.trim().split("\n"), [
          "committed",
          "locked./lock ./lock/a ",
          "0",
          "403",
          ".only",
          "overlayfs",
          "/run/t3/ca-certificates.crt",
          ".bashrc",
          "agent 755",
          "agent 644",
          "from-setup",
          "overlayfs",
          "1",
        ]);
        const threadDirectory = vmDirectory(baseDir, first);
        // In the store, and twice in the thread's folder: under its root, and under its home.
        assert.equal(
          Option.getOrUndefined((yield* fs.stat(path.join(threadDirectory, "setup.img"))).nlink),
          3n,
        );
        // Nothing of the setup VM is left: its directory, unit or runtime link.
        assert.deepEqual(yield* fs.readDirectory(path.dirname(threadDirectory)), [
          path.basename(threadDirectory),
        ]);

        // The same setup shares the image; a failing one fails the start with its output.
        const second = VmId.make("vm-setup-second");
        setupScripts.set(second, setupScripts.get(first) ?? "");
        yield* runtime.ensure(second);
        assert.equal(
          Option.getOrUndefined((yield* fs.stat(path.join(threadDirectory, "setup.img"))).nlink),
          5n,
        );
        // A branch that changes the setup gets its own, and takes nothing from the shared one.
        setupScripts.set(branched, setupScripts.get(first) ?? "");
        const own = yield* runtime.ensure(branched);
        const committed = yield* own.exec({ command: ["cat", "/usr/local/share/t3-committed"] });
        assert.equal(committed.stdout, "branch\n");
        assert.equal(
          Option.getOrUndefined((yield* fs.stat(path.join(threadDirectory, "setup.img"))).nlink),
          5n,
        );
        // A branch the host doesn't have yet makes no disk with another's setup, and the next start
        // makes one with its own.
        setupScripts.set(early, setupScripts.get(first) ?? "");
        const unknown = yield* runtime.ensure(early).pipe(Effect.flip);
        assert.include(unknown.message, "can't find the thread's branch");
        branches.set(early, "t3/vm-setup");
        const found = yield* runtime.ensure(early);
        const earlySetup = yield* found.exec({ command: ["cat", "/usr/local/share/t3-committed"] });
        assert.equal(earlySetup.stdout, "branch\n");
        const broken = VmId.make("vm-setup-broken");
        setupScripts.set(broken, "echo setup broke here\n(exit 3)\ntrue");
        const failed = yield* runtime.ensure(broken).pipe(Effect.flip);
        assert.equal(failed._tag, "VmBootError");
        assert.include(failed.message, "exit code 3");
        assert.include(failed.message, "setup broke here");

        // A disk that exists boots regardless, without an image that was made over another VM image,
        // and gets its setup back once that can be made. Its home stays the one it was made with.
        yield* (yield* runtime.ensure(first)).exec({ command: ["touch", "/workspace/work"] });
        yield* runtime.stop(first);
        const setupImage = path.join(threadDirectory, "setup.img");
        yield* fs.remove(setupImage);
        yield* fs.writeFileString(setupImage, "of another image");
        const lsIn = Effect.fnUntraced(function* (vm: VmHandle) {
          const listed = yield* vm.exec({
            command: [
              "sh",
              "-c",
              "ls /workspace/work /usr/local/share/t3-committed 2>/dev/null; " +
                "cat /home/agent/.cache/moved/file; ls -A /home/agent/.cache",
            ],
          });
          return listed.stdout.trim().split("\n");
        });
        const homeLeft = ["from-setup", "moved"];
        // Another setup by the time it can be made.
        const working = (setupScripts.get(first) ?? "").replace("from-setup", "changed");
        setupScripts.set(first, "echo setup broke again\nexit 3");
        const remakes = yield* Queue.unbounded<VmSetupRemake>();
        yield* runtime.setupRemakes.pipe(
          Stream.runForEach((remake) => Queue.offer(remakes, remake)),
          Effect.forkScoped({ startImmediately: true }),
        );
        assert.deepEqual(yield* lsIn(yield* runtime.ensure(first)), [
          "/workspace/work",
          ...homeLeft,
        ]);
        assert.deepEqual(yield* Queue.take(remakes), {
          vmId: first,
          missing: {
            reason: "script-failed",
            exitCode: 3,
            output: "==> Project settings setup\nsetup broke again",
          },
        });
        yield* runtime.stop(first);
        setupScripts.set(first, working);
        yield* fs.rename(project, `${project}-gone`);
        const without = yield* runtime.ensure(first);
        assert.deepEqual(yield* lsIn(without), ["/workspace/work", ...homeLeft]);
        assert.deepEqual(yield* Queue.take(remakes), {
          vmId: first,
          missing: { reason: "repository-unavailable" },
        });
        yield* fs.rename(`${project}-gone`, project);

        // Hibernated, it resumes with its processes, though its setup could be made by now.
        const pid = yield* startDetached(without, "sleep 9999");
        yield* Scope.close(scope, Exit.void);
        const next = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const restarted = yield* runtimeIn(next);
        const resumed = yield* restarted.ensure(first);
        assert.equal((yield* resumed.exec({ command: ["kill", "-0", pid] })).exitCode, 0);
        assert.deepEqual(yield* lsIn(resumed), ["/workspace/work", ...homeLeft]);
        yield* restarted.stop(first);
        const remade = yield* restarted.setupRemakes.pipe(
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        assert.deepEqual(yield* lsIn(yield* restarted.ensure(first)), [
          "/usr/local/share/t3-committed",
          "/workspace/work",
          ...homeLeft,
        ]);
        assert.deepEqual(Option.getOrUndefined(yield* Fiber.join(remade)), { vmId: first });
        yield* Scope.close(next, Exit.void);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, SystemdUnits.layer))),
  );
});

// A start checks for the guest agent's cargo build first, which a fresh checkout lacks.
const hasKvm = (() => {
  try {
    NodeFS.accessSync("/dev/kvm", NodeFS.constants.R_OK | NodeFS.constants.W_OK);
    NodeFS.accessSync(`${process.env.XDG_RUNTIME_DIR}/systemd/private`);
    NodeFS.accessSync(
      NodePath.join(
        NodeURL.fileURLToPath(new URL("../../..", import.meta.url)),
        GUEST_AGENT_BUILD_PATH,
      ),
    );
    return true;
  } catch {
    return false;
  }
})();
const isLinux = HostProcess.Platform.defaultValue() === "linux";
const uid = process.getuid?.() ?? 1000;
/** Stand-ins for the image, which no test here boots. */
const fakeImages = (baseDir: string) => {
  const images = NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER);
  NodeFS.mkdirSync(images, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(images, "vmlinux"), "kernel");
  NodeFS.writeFileSync(NodePath.join(images, "rootfs.ext4"), "rootfs");
  NodeFS.writeFileSync(NodePath.join(images, "firecracker"), "", { mode: 0o755 });
};

const bootFailure = (error: { readonly _tag: string }) =>
  error._tag === "VmBootError" ? (error as VmBootError) : undefined;

/** A host whose launcher allows `isolated`: Landlock, user namespaces and useradd's subids. */
const ISOLATED_HOST: LauncherProbe = {
  landlockAbi: 9,
  userns: true,
  newuidmap: true,
  subuid: { start: 524_288, count: 65_536 },
  subgid: { start: 589_824, count: 65_536 },
  kvm: true,
  containedSandbox: true,
  version: "test",
  firecrackerSha256: null,
  bwrapSha256: null,
};
/** Fedora with an SSSD user: no subordinate ids, so `contained`. */
const NO_SUBIDS = { subuid: null, subgid: null } as const;

/**
 * The image folder's launcher, which answers `probe`, and `slot` for one VM, always slot 0;
 * rewritten, the next check reads it anew.
 */
const fakeLauncher = (
  baseDir: string,
  probe: Partial<LauncherProbe> = {},
  directory = NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER),
) => {
  const file = NodePath.join(directory, LAUNCHER);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const answer = JSON.stringify({ ...ISOLATED_HOST, ...probe });
  // `slot allocate --map M --slots-dir S --vm V`
  const slot = `if [ "$1 $2" = "slot allocate" ]; then
  mkdir -p "$4" && mkdir -p -m 700 "$6/00000" &&
  printf '{"version":1,"slots":{"%s":{"slot":0,"slotsDirectory":"%s"}}}' "$8" "$6" > "$4/${SLOT_MAP_FILE}" &&
  echo 0; exit
fi
[ "$1" = slot ] && exit 0`;
  NodeFS.writeFileSync(file, `#!/bin/sh\n${slot}\ncat <<'EOF'\n${answer}\nEOF\n`, { mode: 0o755 });
  return file;
};

/** A contained thread's directory with a disk over a layer, as a VM made before `isolated` left it. */
const containedThread = (baseDir: string, vmId: VmId) => {
  const directory = NodePath.join(baseDir, "vm", "threads", vmId);
  const layerStore = NodePath.join(baseDir, "vm", "layers", "repo");
  const layer = NodePath.join(layerStore, "1765000000000-abcdef.sqfs");
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.mkdirSync(layerStore, { recursive: true });
  NodeFS.writeFileSync(layer, "layer", { mode: 0o444 });
  NodeFS.linkSync(layer, NodePath.join(directory, "layer.sqfs"));
  NodeFS.writeFileSync(NodePath.join(directory, "data.ext4"), "disk", { mode: 0o600 });
  return { directory, layer, disk: NodePath.join(directory, "data.ext4") };
};

describe("FirecrackerVmRuntime isolation levels", () => {
  it.live.runIf(isLinux && hasKvm)(
    "takes the strongest level the host allows, and names the fix for the ones it doesn't",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-levels-" });
        fakeImages(baseDir);
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const runtime = yield* buildRuntime({ baseDir, scope, units: fakeUnits([]).layer });
        const isolation = Effect.map(
          runtime.availability,
          (availability) => availability.isolation,
        );

        const launcher = NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER, LAUNCHER);
        assert.deepEqual(yield* isolation, {
          reason: "launcher-missing",
          detail: `${launcher} is missing.`,
        });
        const refused = bootFailure(
          yield* Effect.flip(runtime.ensure(VmId.make("levels-refused"))),
        );
        assert.include(refused?.message, `${launcher} is missing.`);
        // A packaged server's first start downloads the image, launcher and all: nothing blocks it.
        const packaged = yield* buildRuntime({
          baseDir,
          scope,
          units: fakeUnits([]).layer,
          buildsMissingImage: true,
        });
        const beforeDownload = yield* packaged.availability;
        assert.isTrue(beforeDownload.available);
        assert.isUndefined(beforeDownload.isolation);

        fakeLauncher(baseDir);
        assert.deepEqual(yield* isolation, { level: "isolated" });
        // A root-installed launcher counts only at a compatible version, with this server's pins.
        const { systemLauncher } = launcherHostIn(baseDir);
        const compatible = {
          version: [...COMPATIBLE_LAUNCHER_VERSIONS][0] ?? "",
          firecrackerSha256: HOST_FILES.firecracker.sha256,
          bwrapSha256: HOST_FILES.bwrap.sha256,
        };
        NodeFS.copyFileSync(fakeLauncher(baseDir, compatible), systemLauncher);
        NodeFS.writeFileSync(launcher, "#!/bin/sh\nexit 1\n");
        assert.deepEqual(yield* isolation, { level: "isolated" });
        NodeFS.copyFileSync(
          fakeLauncher(baseDir, { ...compatible, bwrapSha256: null }),
          systemLauncher,
        );
        NodeFS.writeFileSync(launcher, "#!/bin/sh\nexit 1\n");
        assert.equal((yield* isolation)?.reason, "launcher-missing");
        // On Ubuntu the image folder's launcher is refused, so the fix is updating the package, and
        // no weaker VM runs meanwhile.
        fakeLauncher(baseDir, { userns: false });
        assert.deepEqual(yield* isolation, {
          reason: "userns-unavailable",
          detail: `${systemLauncher} doesn't match this server (it pins another Firecracker or bwrap): F10 Code and the f10code-vm-launcher package must come from the same release. The f10code-vm-launcher package comes from F10 Code's apt repository, which the command adds if it isn't set up. VMs don't run contained instead: update the f10code-vm-launcher package, or F10 Code if that is the older one.`,
          fix: LAUNCHER_FIX,
        });
        NodeFS.rmSync(systemLauncher);

        fakeLauncher(baseDir, NO_SUBIDS);
        const contained = yield* isolation;
        assert.equal(contained?.level, "contained");
        assert.equal(contained?.reason, "subids-missing");
        assert.equal(contained?.fix?.type, "subids");

        // Too few ids is as good as none: isolated VMs take theirs from the range's top half.
        fakeLauncher(baseDir, { subgid: { start: 100_000, count: 1000 } });
        assert.equal((yield* isolation)?.level, "contained");

        // Stock Ubuntu: AppArmor blocks user namespaces, and systemd drops a user unit's sandbox;
        // uidmap isn't installed, and /dev/kvm is the kvm group's.
        fakeLauncher(baseDir, {
          userns: false,
          newuidmap: false,
          kvm: false,
          containedSandbox: false,
        });
        const ubuntu = yield* isolation;
        assert.equal(ubuntu?.level, undefined);
        assert.equal(ubuntu?.reason, "userns-unavailable");
        for (const missing of ["user namespace", "newuidmap", "/dev/kvm", "contained either"]) {
          assert.include(ubuntu?.detail, missing);
        }
        assert.deepEqual(ubuntu?.fix, LAUNCHER_FIX);
        // Below Landlock ABI 9 a contained VM could connect to the user's bus: none start.
        fakeLauncher(baseDir, { ...NO_SUBIDS, landlockAbi: 8 });
        const oldKernel = yield* isolation;
        assert.equal(oldKernel?.level, undefined);
        assert.include(oldKernel?.detail, "Landlock ABI 9");
        // Without the helpers, a user namespace alone doesn't make isolated VMs.
        fakeLauncher(baseDir, { newuidmap: false });
        assert.equal((yield* isolation)?.reason, "userns-unavailable");

        fakeLauncher(baseDir, { landlockAbi: 0 });
        assert.deepEqual(yield* isolation, { reason: "landlock-unavailable" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(isLinux && hasKvm)(
    "moves a contained VM into an isolated slot, and starts it through the launcher with only a umask",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-levels-" });
        fakeImages(baseDir);
        const launcher = fakeLauncher(baseDir);
        const vmId = VmId.make("levels-isolated");
        const old = containedThread(baseDir, vmId);
        const diskBefore = NodeFS.statSync(old.disk);
        const slot = NodePath.join(baseDir, "vm", "slots", "00000");
        // The top of each range, less the slot.
        const vmUid = 524_288 + 65_536 - 1;
        const acls: Array<string> = [];
        const user = fakeUnits([], () => {
          acls.push(NodeChildProcess.execFileSync("getfacl", ["-pn", slot], { encoding: "utf8" }));
        });
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const runtime = yield* buildRuntime({ baseDir, scope, units: user.layer });

        // The fake manager fails the unit start that would launch Firecracker.
        const failed = yield* Effect.flip(runtime.ensure(vmId));
        assert.equal(bootFailure(failed)?.stage, "start");
        assert.isFalse(NodeFS.existsSync(old.directory));
        // Renamed, not copied: the snapshot's inputs and the layer's link count stay.
        assert.equal(NodeFS.statSync(NodePath.join(slot, "data.ext4")).ino, diskBefore.ino);
        assert.equal(NodeFS.statSync(old.layer).nlink, 2);

        const [unit] = user.transients;
        assert.deepEqual(unit?.execStart.argv, [
          "env",
          "-i",
          launcher,
          "isolated",
          "--slot",
          "0",
          "--slot-dir",
          slot,
          "--firecracker",
          NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER, "firecracker"),
          "--bwrap",
          NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER, "bwrap"),
        ]);
        assert.equal(unit?.workingDirectory, slot);
        assert.deepEqual(unit?.sandbox, { UMask: "0007", KeyringMode: "private" });
        // Granted to the VM's own uid before the start, and taken back after it failed.
        assert.include(acls[0], `user:${vmUid}:--x`);
        const after = NodeChildProcess.execFileSync("getfacl", ["-pn", slot], { encoding: "utf8" });
        assert.notInclude(after, `user:${vmUid}`);
        assert.deepEqual(NodeFS.readdirSync(NodePath.join(slot, "run")), []);

        const state = Option.getOrUndefined(yield* runtime.state(vmId).pipe(Stream.runHead));
        assert.equal(state?.status, "stopped");
        assert.equal(state?.isolation, "isolated");

        // Its subids gone, it stays isolated rather than move down.
        fakeLauncher(baseDir, NO_SUBIDS);
        const downgrade = bootFailure(yield* Effect.flip(runtime.ensure(vmId)));
        assert.include(downgrade?.message, "This thread's VM runs isolated");
        assert.include(downgrade?.message, "Settings → VM threads shows the command");
        assert.equal(user.transients.length, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(isLinux && hasKvm)(
    "starts a contained VM through the launcher, in the sandboxed user unit",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-levels-" });
        fakeImages(baseDir);
        const launcher = fakeLauncher(baseDir, NO_SUBIDS);
        const vmId = VmId.make("levels-contained");
        const thread = containedThread(baseDir, vmId);
        const user = fakeUnits([]);
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const runtime = yield* buildRuntime({ baseDir, scope, units: user.layer });

        const failed = yield* Effect.flip(runtime.ensure(vmId));
        assert.equal(bootFailure(failed)?.stage, "start");
        const [unit] = user.transients;
        assert.deepEqual(unit?.execStart.argv, [
          "env",
          "-i",
          launcher,
          "contained",
          "--slot-dir",
          thread.directory,
          "--firecracker",
          NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER, "firecracker"),
        ]);
        assert.equal(unit?.sandbox?.["NoNewPrivileges"], true);
        assert.equal(unit?.sandbox?.["PrivateUsersEx"], "self");
        assert.equal(unit?.sandbox?.["KeyringMode"], "private");
        assert.deepEqual(unit?.sandbox?.["ReadWritePaths"], [thread.directory]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(isLinux)(
    "in a sandboxed server, says what the host VM broker lacks, with the command that installs it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-broker-availability-" });
        fakeImages(baseDir);
        const binaries = NodePath.join(baseDir, "app");
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const sandboxed = (broker: { readonly socket: string; readonly otherHome?: string }) =>
          buildRuntime({ baseDir, scope, broker: { ...broker, binaries } });

        // Not installed: install's socket is removed when it stops, so there is no file.
        const missing = yield* sandboxed({ socket: NodePath.join(baseDir, "no-broker.sock") });
        const notInstalled = yield* missing.availability;
        assert.deepInclude(notInstalled, { available: false, reason: "flatpak-sandbox" });
        assert.equal(notInstalled.broker?.problem, "missing");
        assert.equal(notInstalled.broker?.installBranch, "stable");
        assert.include(notInstalled.broker?.detail, "Could not connect");
        const refused = yield* Effect.flip(missing.ensure(VmId.make("broker-missing")));
        assert.deepInclude(refused, { _tag: "VmUnavailableError", reason: "flatpak-sandbox" });

        const newer = yield* fakeBroker((_request, { send }) => send(hostReport(ISOLATED_HOST)), {
          protocol: 2,
        });
        assert.deepEqual((yield* (yield* sandboxed(newer)).availability).broker, {
          problem: "other-version",
          detail:
            "The host VM broker's probe failed: It speaks protocol 2, from another F10 Code version.",
          installBranch: "stable",
        });

        // Its VMs are in another home than this server's: nothing is asked of it.
        const current = yield* fakeBroker((_request, { send }) => send(hostReport(ISOLATED_HOST)));
        const moved = yield* sandboxed({ socket: current.socket, otherHome: "Moved." });
        assert.deepEqual(yield* moved.availability, {
          available: false,
          reason: "flatpak-sandbox",
          broker: { problem: "other-home", detail: "Moved." },
        });
        const probes = (broker: { readonly requests: ReadonlyArray<FakeBrokerRequest> }) =>
          broker.requests.filter((request) => request.op === "probe").length;
        assert.equal(probes(current), 0);

        // Isolated only: a host that would run VMs contained gets the fix for isolated instead,
        // whatever the setting says.
        const ubuntu = yield* fakeBroker((_request, { send }) =>
          send(hostReport({ ...ISOLATED_HOST, userns: false })),
        );
        const contained = yield* (yield* sandboxed(ubuntu)).availability;
        assert.isUndefined(contained.broker);
        assert.isUndefined(contained.isolation?.level);
        assert.equal(contained.isolation?.reason, "userns-unavailable");
        assert.deepEqual(contained.isolation?.fix, LAUNCHER_FIX);
        assert.equal(probes(ubuntu), 1);
        const isolated = yield* (yield* sandboxed(current)).availability;
        assert.deepEqual(isolated.isolation, { level: "isolated" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(isLinux)(
    "Remove VM setup asks the host VM broker, and only a sandboxed server has one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-remove-setup-" });
        fakeImages(baseDir);
        const binaries = NodePath.join(baseDir, "app");
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );

        const host = yield* buildRuntime({ baseDir, scope });
        assert.deepInclude(yield* Effect.flip(host.removeSetup), { _tag: "VmSetupRemoveError" });

        const broker = yield* fakeBroker((request, { send }) =>
          send(request.op === "remove-setup" ? { type: "done" } : hostReport(ISOLATED_HOST)),
        );
        const sandboxed = yield* buildRuntime({
          baseDir,
          scope,
          broker: { socket: broker.socket, binaries },
        });
        yield* sandboxed.removeSetup;
        // Nothing the sandbox chooses: the broker removes only the folder it was installed for.
        assert.deepEqual(
          broker.requests.filter((request) => request.op === "remove-setup"),
          [{ protocol: 1, op: "remove-setup" }],
        );

        const failing = yield* fakeBroker((_request, { send }) =>
          send({ type: "error", code: 71, message: "vm is on another file system" }),
        );
        const refused = yield* Effect.flip(
          (yield* buildRuntime({ baseDir, scope, broker: { socket: failing.socket, binaries } }))
            .removeSetup,
        );
        assert.equal(refused._tag, "VmSetupRemoveError");
        assert.include(refused.message, "vm is on another file system");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(isLinux && hasKvm)(
    "in a sandboxed server, places and starts an isolated VM through the host VM broker",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-levels-" });
        fakeImages(baseDir);
        // The Flatpak's own binaries, which the broker runs; the image folder has none.
        const binaries = NodePath.join(baseDir, "app");
        NodeFS.rmSync(NodePath.join(baseDir, "vm", "images", IMAGE_FOLDER, "firecracker"));
        fakeLauncher(baseDir, {}, binaries);
        NodeFS.writeFileSync(NodePath.join(binaries, "firecracker"), "", { mode: 0o755 });
        const vmId = VmId.make("levels-broker");
        containedThread(baseDir, vmId);
        const slotDirectory = NodePath.join(baseDir, "vm", "slots", "00000");
        const held = new Map<string, number>();
        const broker = yield* fakeBroker((request, { send, closed }) =>
          Effect.gen(function* () {
            switch (request.op) {
              case "slots":
                return yield* send({
                  type: "slots",
                  slots: [...held].map(([unit, slot]) => ({ unit, slot })),
                });
              case "probe":
                return yield* send(hostReport(ISOLATED_HOST));
              case "allocate":
                NodeFS.mkdirSync(slotDirectory, { recursive: true, mode: 0o700 });
                held.set(String(request.unit), 0);
                return yield* send({ type: "slot", slot: 0 });
              case "watch":
                yield* send({ type: "watching" });
                return yield* Deferred.await(closed);
              case "start":
                return yield* send({
                  type: "error",
                  code: 75,
                  message: "the job ended failed",
                  method: "StartTransientUnit",
                  result: "failed",
                });
              case "read":
                return yield* send({ type: "unit", state: null });
              case "list":
                return yield* send({ type: "units", units: [] });
              default:
                return yield* send({ type: "done" });
            }
          }),
        );
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const runtime = yield* buildRuntime({
          baseDir,
          scope,
          broker: { socket: broker.socket, binaries },
        });

        const failed = yield* Effect.flip(runtime.ensure(vmId));
        assert.equal(bootFailure(failed)?.stage, "start");
        assert.isTrue(NodeFS.existsSync(NodePath.join(slotDirectory, "data.ext4")));
        const requests = broker.requests.map(({ protocol: _, ...request }) => request);
        const [unit] = [...held.keys()];
        const sent = (op: string): ReadonlyArray<FakeBrokerRequest> =>
          requests.filter((request) => request.op === op);
        assert.deepEqual(sent("allocate"), [{ op: "allocate", unit }]);
        assert.deepEqual(sent("grantVm"), [{ op: "grantVm", writableSetup: false, unit, slot: 0 }]);
        assert.deepEqual(sent("start"), [
          { op: "start", unit, slot: 0, launcher: "app", writableSetup: false },
        ]);
        // Watched before the start, granted before it too.
        assert.deepEqual(
          requests
            .map((request) => request.op)
            .filter((op) => ["grantVm", "watch", "start"].includes(String(op))),
          ["grantVm", "watch", "start"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
