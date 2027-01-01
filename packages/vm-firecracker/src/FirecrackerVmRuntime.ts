/**
 * `VmRuntime` on Firecracker: a shared read-only rootfs, a data disk per VM over a shared project
 * layer, guest commands through the guest agent on the vsock socket.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs.
import * as NodeFSP from "node:fs/promises";

import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import {
  VmId,
  type VmAvailability,
  type VmBrokerStatus,
  type VmIsolationLevel,
  type VmSettings,
  type VmSetupMissing,
  VmSetupRemoveError,
  type VmState,
} from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  hostOsRelease,
  KVM_DEVICE,
  findHostTool,
  probeHost,
  vmImagesDirectory,
  type VmHostFiles,
  type VmHostTools,
} from "./availability.ts";
import { serverImageDirectory } from "./guestImage.ts";
import { VmHostFilesSource } from "@t3tools/host-files/manifest";
import { markImageUsed, sweepImageFolders } from "./imageFolders.ts";
import {
  apiAnswers,
  BOOT_ARGS,
  configureSerial,
  configureVm,
  createSnapshot,
  loadSnapshot,
  PROXY_VSOCK_PORT,
  sendCtrlAltDel,
  setVmPaused,
  SETUP_BUILD_BOOT_ARGS,
  LOGIN_VM_BOOT_ARGS,
  SETUP_HOME_BOOT_ARG,
  SETUP_LAYER_BOOT_ARGS,
  startGuest,
  type VmSnapshotFiles,
} from "./firecracker.ts";
import { HAS_CTRL_ALT_DEL } from "./guestArchitecture.ts";
import { GuestArchiveError, replaceDirectoryFromTar } from "./guestTar.ts";
import {
  changedByUpdate,
  changedHibernationInputs,
  encodeHibernationInputs,
  hibernationInputs,
} from "./hibernationInputs.ts";
import {
  expiredHibernations,
  planHibernationRoom,
  type HibernationUsage,
} from "./hibernationLimits.ts";
import {
  currentIsolation,
  isolatedSlotMapDirectory,
  isolatedSlotCapacity,
  isolatedVmIds,
  isolationRefusal,
  LAUNCHER,
  launcherArguments,
  launcherExitReason,
  VmLauncherHost,
  type LauncherProbe,
} from "./launcher.ts";
import {
  makeProjectLayers,
  ProjectLayerError,
  type ProjectSetupScript,
  sanitizeGuestOutput,
  THREAD_LAYER_FILE,
  THREAD_SETUP_FILE,
} from "./projectLayers.ts";
import {
  isAlive,
  processIdentity,
  readRecord,
  reapOrphans,
  RECORD_FILE,
  removeRecord,
  vmRuntimeRoot,
  vmUnitName,
  writeRecord,
} from "./processRecords.ts";
import {
  managerSocket,
  ownUserUnit,
  SystemdUnits,
  type SystemdConnectError,
  type SystemdUnitError,
  type UnitState,
} from "./systemdUnits.ts";
import * as GuestAgent from "./guestAgent.ts";
import { brokerProblem, type BrokerHostReport } from "./vmBroker.ts";
import { makeGuestAgentDrives, missingGuestAgent } from "./guestAgentDrive.ts";
import { makeGuestPty } from "./guestPty.ts";
import { makeLoginRemovals } from "./loginRemovals.ts";
import { makeVmAccess, type VmAccess, type VmFiles, type VmIds } from "./vmAccess.ts";
import {
  formatSlot,
  ISOLATED_UNIT_SANDBOX,
  VM_UNIT_SANDBOX,
  VM_WORK,
  vmExecStart,
  VM_UNIT_DESCRIPTION,
  type UnitSandbox,
} from "./vmLayout.ts";
import { VmSlotHost, type VmSlots } from "./vmSlots.ts";
import {
  NO_VM_SETUP,
  shortHash,
  threadDirectoryName,
  VmBootError,
  VmInUseError,
  VmCommandError,
  VmDeleteError,
  VmLoginDeleteError,
  type VmEnsureOptions,
  loginVmId,
  loginVmInstance,
  VmNotRunningError,
  VmProxyCaMadeAt,
  VmProxyHandler,
  VmPullError,
  VmClaudeSource,
  VmUserConfigSource,
  VmImageGate,
  VmRepositorySource,
  VmRuntime,
  VmRuntimeConfig,
  VmUnavailableError,
  VM_GUEST_HOME,
  VM_GUEST_PROXY_ENV,
  VM_GUEST_WORKSPACE,
  type VmCommand,
  type VmHandle,
  type VmPersistentProcess,
  type VmProcess,
  type VmFreshStarted,
  type VmSetupRemake,
  type VmSignal,
  type VmThreadRepository,
} from "./VmRuntime.ts";

const BOOT_TIMEOUT = Duration.seconds(30);
// A restored guest's agent is already listening (sshd before it answered within 60 ms in every
// restore measured), so one silent this long is broken; BOOT_TIMEOUT only delays the cold boot.
const RESTORE_CONNECT_TIMEOUT = Duration.seconds(5);
// The guest kills what outlives SIGTERM after 2 s (`image/system.conf`); the rest is for unmounting,
// which a few hundred MiB of dirty pages left unfinished at 2.5 s.
const GRACEFUL_STOP = Duration.seconds(5);

/** Asks the guest to reboot cleanly, after which Firecracker exits; whether it was asked. */
const requestReboot = (apiSocket: string, agent: GuestAgent.GuestAgentTarget) =>
  HAS_CTRL_ALT_DEL ? sendCtrlAltDel(apiSocket) : GuestAgent.shutDown(agent);
const GUEST_SYNC_TIMEOUT = Duration.seconds(10);
const GUEST_LEFTOVERS_TIMEOUT = Duration.seconds(2);
/**
 * Exits with `ENDED` when the process is gone or can't come back: a zombie, or one that a signal
 * killed or that exits (`PF_SIGNALED`, `PF_EXITING`) or has a SIGKILL to come. On a slow machine a
 * message can come that early. It waits for the end, since until then the process has its locks.
 */
const ENDED = 3;
const STILL_RUNS = `ending() {
  local stat name value
  read -r stat < "/proc/$1/stat" || return 0
  while read -r name value; do
    case $name in SigPnd: | ShdPnd:) (( 0x$value & 0x100 )) && return 0 ;; esac
  done < "/proc/$1/status"
  set -- \${stat##*) }
  case $1 in Z | X) return 0 ;; esac
  (( $7 & 0x404 ))
}
ending "$1" || exit 0
for (( tries = 0; tries < 50; tries++ )); do
  [ -d "/proc/$1" ] || break
  sleep 0.1
done
exit ${ENDED}`;
/**
 * Exits with `NOTHING_LEFT` when the agent user runs only this and the agents' own sessions, which
 * resume by themselves: those led by a binary of `/opt/claude`, and those it is given, of the
 * persistent processes. Claude gives each shell a session of its own. It looks twice: a process
 * killed just before may take a moment to go.
 */
const NOTHING_LEFT = 3;
const GUEST_LEFTOVERS = `agents=" $* "
runs() {
  for process in /proc/[0-9]*; do
    [ -O "$process" ] && read -r stat 2>/dev/null < "$process/stat" || continue
    set -- \${stat##*) }
    [ "$1" = Z ] || [ "$4" = $$ ] && continue
    case $agents in *" $4 "*) continue ;; esac
    case $(readlink "/proc/$4/exe") in /opt/claude/*) continue ;; esac
    return 0
  done
  return 1
}
runs && sleep 0.1 && runs || exit ${NOTHING_LEFT}`;
const TERMINATE_GRACE = Duration.seconds(2);
const KILL_GRACE = Duration.seconds(1);
const MAX_EXEC_OUTPUT = 4 * 1024 * 1024;
const MAX_PEEK_OUTPUT = 1024 * 1024;
const MAX_UNIX_SOCKET_PATH = 107;
// A stop job, or a kill, ends Firecracker within milliseconds; this only bounds a lost signal.
const UNIT_EXIT_TIMEOUT = Duration.seconds(5);
const GUEST_PATH_MISSING = 66;
/** Moves the folder `$1` to `$2`, or its files into one there, as `copyInDirectory` says. */
const PLACE_DIRECTORY_SCRIPT = String.raw`set -e
sync
if [ ! -e "$2" ]; then exec mv -T -- "$1" "$2"; fi
cd -- "$1"
export TARGET="$2"
find . -type d -exec sh -c 'set -e; for file; do mkdir -p -- "$TARGET/$file"; done' sh {} +
find . ! -type d -exec sh -c '
  set -e
  for file; do
    to="$TARGET/$file"
    if [ -s "$to" ] || [ -L "$to" ]; then
      case "$file" in *.jsonl) ;; *) continue ;; esac
      [ "$(stat -c %s -- "$file")" -gt "$(stat -c %s -- "$to")" ] || continue
    fi
    mv -f -T -- "$file" "$to"
  done
' sh {} +
rm -rf -- "$1"`;
const HIBERNATION_EXPIRY_SWEEP = Duration.hours(1);
const SHUTDOWN_LIMIT = Duration.seconds(15);
// Answers within 50 ms once listening; until then Firecracker refuses the connection at once.
const AGENT_PING_TIMEOUT = Duration.seconds(2);
// A setup runs once per setup image; this only bounds one that hangs.
const SETUP_TIMEOUT = Duration.minutes(30);
const CAPTURE_TIMEOUT = Duration.minutes(10);
// The guest runs the other end, and a pull that never ends would keep the VM's next ones waiting.
const PULL_TIMEOUT = Duration.minutes(2);
/** For a guest to start a terminal's shell. Whoever opens one can't give up on it sooner. */
const OPEN_PTY_TIMEOUT = Duration.seconds(10);
const SETUP_OUTPUT_TAIL = 4096;
// The setup VM's agent runs commands as root (`t3-setup-generator`).
const SETUP_ENV: Readonly<Record<string, string>> = {
  // The agent's: what a setup installs or caches there is where the agent's tools look.
  HOME: VM_GUEST_HOME,
  USER: "root",
  LOGNAME: "root",
  SHELL: "/bin/bash",
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C.UTF-8",
  DEBIAN_FRONTEND: "noninteractive",
  ...VM_GUEST_PROXY_ENV,
};

/** Every guest process starts with exactly this plus its command's own `env`. */
const GUEST_BASE_ENV: Readonly<Record<string, string>> = {
  HOME: VM_GUEST_HOME,
  USER: "agent",
  LOGNAME: "agent",
  SHELL: "/bin/bash",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const encoder = new TextEncoder();
const isGuestArchiveError = Schema.is(GuestArchiveError);
const isProjectLayerError = Schema.is(ProjectLayerError);
const isVmId = Schema.is(VmId);

/** A host-side boot step failed; the cause of a `VmBootError`. */
class VmHostStepError extends Schema.TaggedError<VmHostStepError>()("VmHostStepError", {
  // `repository`: the thread has no repository and branch to layer a new disk over.
  // `thread-directory`: an isolated VM's slot directory is missing.
  // `launcher`: an isolated or contained VM has no launcher to start it.
  step: Schema.Literals([
    "launcher",
    "mkfs.ext4",
    "mksquashfs",
    "repository",
    "socket-path",
    "runtime-directory",
    "thread-directory",
  ]),
  exitCode: Schema.optional(Schema.Number),
}) {}
const isVmHostStepError = Schema.is(VmHostStepError);

/**
 * The thread directory's files, as the host sees them in it and Firecracker under `VM_WORK`. The
 * boot files are hard links, so a hibernated VM restores over the exact files it booted with.
 */
/** What Firecracker binds in `run/`; the host VM broker checks the same names (slot_acl.rs). */
export const RUN_SOCKETS = { api: "api.sock", vsock: "v.sock" } as const;

const IN_DIRECTORY = {
  kernel: "vmlinux",
  rootfs: "rootfs.ext4",
  agent: "agent.sqfs",
  claude: "claude.sqfs",
  userConfig: "user-config.sqfs",
  layer: THREAD_LAYER_FILE,
  setup: THREAD_SETUP_FILE,
  setupHome: "home.img",
  dataDisk: "data.ext4",
  run: "run",
  vsock: `run/${RUN_SOCKETS.vsock}`,
  firecrackerLog: "firecracker.log",
  serialLog: "serial.log",
  hibernation: "hibernation",
  snapshot: { state: "hibernation/vmstate", memory: "hibernation/memory" },
  pendingState: "hibernation/vmstate.pending",
} as const;

/**
 * What an isolated VM's uid gets in its directory while it runs. Never its boot links, layer or
 * setup images: those are store files other VMs link too, readable by anyone who can reach them.
 */
export const vmFilesIn = (directory: string): VmFiles => {
  const inDirectory = (relative: string) => `${directory}/${relative}`;
  return {
    directory,
    hibernation: inDirectory(IN_DIRECTORY.hibernation),
    readWrite: [
      IN_DIRECTORY.dataDisk,
      IN_DIRECTORY.firecrackerLog,
      IN_DIRECTORY.serialLog,
      IN_DIRECTORY.snapshot.memory,
      IN_DIRECTORY.snapshot.state,
      IN_DIRECTORY.pendingState,
    ].map(inDirectory),
    run: inDirectory(IN_DIRECTORY.run),
  };
};

const inVm = (file: string) => `${VM_WORK}/${file}`;
const IN_VM = {
  kernel: inVm(IN_DIRECTORY.kernel),
  rootfs: inVm(IN_DIRECTORY.rootfs),
  agent: inVm(IN_DIRECTORY.agent),
  claude: inVm(IN_DIRECTORY.claude),
  userConfig: inVm(IN_DIRECTORY.userConfig),
  layer: inVm(IN_DIRECTORY.layer),
  setup: inVm(IN_DIRECTORY.setup),
  setupHome: inVm(IN_DIRECTORY.setupHome),
  dataDisk: inVm(IN_DIRECTORY.dataDisk),
  vsock: inVm(IN_DIRECTORY.vsock),
  serialLog: inVm(IN_DIRECTORY.serialLog),
  snapshot: {
    state: inVm(IN_DIRECTORY.snapshot.state),
    memory: inVm(IN_DIRECTORY.snapshot.memory),
  },
  pendingState: inVm(IN_DIRECTORY.pendingState),
} as const;

const BOOT_LINKS = ["kernel", "rootfs", "agent", "claude", "userConfig"] as const;

type ProjectLayers = Effect.Success<ReturnType<typeof makeProjectLayers>>;

/**
 * Where a thread's VM lives, at which isolation level. `contained`: `<T3 home>/vm/threads`, a
 * directory per thread. `isolated`: `<T3 home>/vm/slots`, each VM's directory its slot's, and it
 * runs as the slot's own uid.
 */
interface VmHome {
  readonly level: VmIsolationLevel;
  readonly root: string;
  /** Where its thread directories are: `threads/`, or `slots/`. */
  readonly threads: string;
  readonly layers: ProjectLayers;
  /** Which slot each VM holds; none for `contained`, whose directories are named by thread. */
  readonly slots: VmSlots | undefined;
}

/** Stronger levels first; a thread's disk never moves to a weaker one. */
const LEVEL_RANK: Readonly<Record<VmIsolationLevel, number>> = {
  isolated: 0,
  contained: 1,
};

/** What a rootless start runs Firecracker with; `probe` gives an isolated VM's ids. */
interface VmLaunch {
  readonly launcher: string | undefined;
  readonly bwrap: string;
  readonly probe: LauncherProbe | undefined;
}

interface ThreadPaths {
  readonly home: VmHome;
  /** Isolated, the thread's slot. */
  readonly slot: number | undefined;
  readonly directory: string;
  readonly dataDisk: string;
  readonly layer: string;
  /** The thread's setup image, made over the image the VM boots; absent without a setup. */
  readonly setup: string;
  /**
   * The setup image its disk was made with, whose home folder the disk's own is an overlay over.
   * Like the layer it never changes while the disk is there, whatever becomes of `setup`.
   */
  readonly setupHome: string;
  readonly bootLinks: Readonly<Record<(typeof BOOT_LINKS)[number], string>>;
  readonly serialLog: string;
  readonly firecrackerLog: string;
  readonly record: string;
  /** Delete VM leaves it alone in the directory: the thread's VM existed. */
  readonly deleted: string;
  /**
   * There from each start until a stop somebody asked for, or a hibernate with nothing left running.
   * A cold boot that finds it lost what ran, whatever ended the VM: a failed or dropped snapshot, a
   * crash, or a server that died. Holds `update` once that is known to be why.
   */
  readonly unstopped: string;
  /**
   * `snapshot.state` makes the VM restorable and only exists complete and unused. `snapshot.memory`
   * stays while the VM that loaded or last snapshotted it runs, as the file its next diff writes into.
   */
  readonly hibernation: string;
  readonly snapshot: VmSnapshotFiles;
  readonly pendingState: string;
  /** What the snapshot was booted over; written before `snapshot.state`, which needs it to restore. */
  readonly inputs: string;
  /** Where Firecracker binds its sockets. */
  readonly run: string;
  readonly unit: string;
  /** A short link to `run`, through which the host reaches the sockets. */
  readonly runtime: string;
  readonly apiSocket: string;
  readonly vsock: string;
  readonly proxySocket: string;
}

/** An isolated VM's own uid (its slot's), and what grants it its files. */
interface SlotUid {
  readonly slot: number;
  readonly ids: VmIds;
  readonly access: VmAccess;
  readonly files: VmFiles;
}

interface RunningVm {
  readonly vmId: VmId;
  /** Its unit is `paths.unit`. */
  readonly paths: ThreadPaths;
  readonly slotUid: SlotUid | undefined;
  readonly scope: Scope.Closeable;
  /** Done when the unit is gone, with the last state systemd reported for it. */
  readonly exited: Deferred.Deferred<UnitState | undefined>;
  readonly guestCid: number;
  readonly agent: GuestAgent.GuestAgentTarget;
  /** Guest connections open through the proxy socket; a restore would close them. */
  readonly proxyConnections: { open: number };
  /** Its encoded `HibernationInputs`, recorded beside each snapshot. */
  readonly inputs: string;
  readonly memoryBytes: number;
  leases: number;
  /** Open spawned commands, which a server stop kills before it snapshots. */
  readonly sessions: Set<GuestAgent.GuestAgentProcess>;
  idleTimer: Fiber.Fiber<void> | undefined;
  /** `Full` once a snapshot failed: its memory file is gone, and a diff needs it as the base. */
  snapshotType: "Full" | "Diff";
  /** Once it loaded or wrote `memory`, which its next diff then needs as the base. */
  memoryBase: boolean;
  /** Set while a hibernate holds the VM paused; done once it runs again or is stopping. */
  paused: Deferred.Deferred<void> | undefined;
  stopping: boolean;
}

interface ScannedUsage extends HibernationUsage {
  readonly home: VmHome;
  /** Undefined for a directory no thread known to this server resolves to. */
  readonly vmId: VmId | undefined;
}

/** 1.6% of it is taken at once, and an idle agent of OpenCode's takes 250 MiB. */
const LOGIN_VM_MAX_MEMORY_MIB = 64 * 1024;

/** A `spawnPersistent` process: it outlives its VM's hibernations, not its stops. */
interface PersistentProcess {
  readonly child: GuestAgent.GuestAgentDetachable;
  readonly lock: Semaphore.Semaphore;
  /** The VM it keeps running (holding a lease), from a write until its owner says it is idle. */
  readonly holder: { vm: RunningVm | undefined };
}

interface ThreadEntry {
  readonly vmId: VmId;
  readonly lock: Semaphore.Semaphore;
  readonly persistent: Set<PersistentProcess>;
  /** Taken by each pull, so the copy a pull leaves on the host is never older than the last one's. */
  readonly pulls: Semaphore.Semaphore;
  transition: "starting" | "stopping" | undefined;
  waitingFor: VmState["waitingFor"];
  imageProgress: VmState["imageProgress"];
  vm: RunningVm | undefined;
  failure: VmState["failure"];
}

/** A start whose caller may leave before it is done. */
interface VmStart {
  /** A guest is resuming, or up: ending it now would lose its memory. */
  launching: boolean;
  callerLeft: boolean;
}

/** What a thread may be told of a setup that couldn't be made: never a host path. */
const setupMissing = (cause: unknown): VmSetupMissing => {
  if (isVmHostStepError(cause)) {
    return { reason: cause.step === "repository" ? "repository-unavailable" : "other" };
  }
  if (!isProjectLayerError(cause)) return { reason: "other" };
  if (cause.step === "fetch") return { reason: "repository-unavailable" };
  if (cause.step !== "setup") return { reason: "other" };
  const reason = cause.setupProblem ?? "other";
  // Without output of the setup's own, what the host found says more than the reason alone.
  const output =
    cause.output || (reason === "file-invalid" || reason === "other" ? cause.reason : undefined);
  return {
    reason,
    ...(reason === "script-failed" && cause.exitCode !== undefined
      ? { exitCode: cause.exitCode }
      : {}),
    ...(output ? { output } : {}),
  };
};

const make = Effect.gen(function* () {
  const config = yield* VmRuntimeConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const units = yield* SystemdUnits;
  const launcherHost = yield* VmLauncherHost;
  const slotHost = yield* VmSlotHost;
  const proxyHandler = yield* VmProxyHandler;
  const proxyCaMadeAt = yield* VmProxyCaMadeAt;
  const repositoryFor = yield* VmRepositorySource;
  const claudeFor = yield* VmClaudeSource;
  const userConfigFor = yield* VmUserConfigSource;
  const imageGate = yield* VmImageGate;
  const environment = yield* HostProcess.Environment;
  const userId = yield* HostProcess.UserId;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const pid = yield* HostProcess.ProcessId;
  const onShutdownSignal = yield* HostProcess.OnShutdownSignal;
  const layerContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // Only these: the full layer context carries the layer's Scope, which would replace a caller's
  // (a spawn's process and idle lease would then live until the server stops).
  const hostFilesSource = yield* VmHostFilesSource;
  const provideHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(VmHostFilesSource, hostFilesSource),
      Effect.provideContext(Context.pick(FileSystem.FileSystem, Path.Path)(layerContext)),
    );
  const runFork = Effect.runForkWith(layerContext);
  const layerScope = yield* Effect.scope;
  // Every VM's scope forks from this one, so the graceful stop below runs before any of them closes.
  const vmsScope = yield* Scope.fork(layerScope);
  // Starts outlive callers that leave. Closes before the VMs' scope, whose exit watches an
  // interrupted start's cleanup needs.
  const startsScope = yield* Scope.fork(layerScope, "parallel");

  const layersAt = (root: string) =>
    makeProjectLayers({ directory: path.join(root, "layers"), searchPath: environment.PATH });
  const userRoot = path.join(config.baseDir, "vm");
  const userLayers = yield* layersAt(userRoot);
  const userHome: VmHome = {
    level: "contained",
    root: userRoot,
    threads: path.join(userRoot, "threads"),
    layers: userLayers,
    slots: undefined,
  };
  // Slots on the T3 home's file system, so its VMs link the home's own images, drives and layers;
  // their map the user's, as the subordinate ids are.
  const isolatedSlotMap =
    launcherHost.slotMap ??
    isolatedSlotMapDirectory(environment, yield* HostProcess.HomeDirectory, path);
  // A dev server's guest files can change while it runs, so each probe names the folder anew.
  const imageDirectory = serverImageDirectory(config.baseDir).pipe(provideHost);
  const isolatedSlots = yield* slotHost.slots({
    mapDirectory: isolatedSlotMap,
    slotsDirectory: path.join(userRoot, "slots"),
    launcher: imageDirectory.pipe(Effect.map((directory) => path.join(directory, LAUNCHER))),
    runtimeDirectory: environment.XDG_RUNTIME_DIR,
  });
  const isolatedHome: VmHome = {
    ...userHome,
    level: "isolated",
    threads: path.join(userRoot, "slots"),
    slots: isolatedSlots,
  };
  const homes = [userHome, isolatedHome];
  const homeAt = (level: VmIsolationLevel) => (level === "isolated" ? isolatedHome : userHome);

  /**
   * A sandboxed server's host facts, from its host VM broker, or why the broker can't be used;
   * a host server has no report and checks its own host.
   */
  const hostReport: Effect.Effect<
    { readonly report: BrokerHostReport | undefined } | { readonly problem: VmBrokerStatus }
  > = Effect.gen(function* () {
    const broker = launcherHost.broker;
    if (broker === undefined) return { report: undefined };
    if (broker.otherHome !== undefined) {
      return { problem: { problem: "other-home", detail: broker.otherHome } };
    }
    return yield* broker.probe.pipe(
      Effect.map((report) => ({ report })),
      Effect.catch((error) =>
        Effect.succeed({ problem: brokerProblem(error, broker.installBranch) }),
      ),
    );
  });

  const osRelease = hostOsRelease(launcherHost.broker !== undefined);

  /** The level a start uses now, from the launcher's probe, here or by the host VM broker. */
  const isolationStatus = Effect.fnUntraced(
    function* (settings: VmSettings, reported: BrokerHostReport | undefined) {
      const { found, isolation } = yield* currentIsolation({
        imageDirectory: yield* imageDirectory,
        requireIsolation: settings.vmRequireIsolation,
        aptSuite: config.aptSuite,
        reported,
      }).pipe(
        Effect.provideService(VmLauncherHost, launcherHost),
        Effect.provideService(VmHostFilesSource, hostFilesSource),
      );
      const { probe } = found;
      const launch: VmLaunch = {
        launcher: found.launcher,
        bwrap: found.bwrap,
        probe: probe === undefined || "error" in probe ? undefined : probe,
      };
      // The image's download, which the next start makes, brings the launcher.
      const launcherPending = found.launcher === undefined && imageGate.buildsMissing;
      return { isolation, launch, launcherPending };
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  type IsolationStatus = Effect.Success<ReturnType<typeof isolationStatus>>;

  const loginRemovals = yield* makeLoginRemovals(path.join(config.stateDir, "login-vm-removals"));
  const hasProviderInstance = config.hasProviderInstance ?? (() => Effect.succeed(true));

  const agentDrives = yield* makeGuestAgentDrives(path.join(config.baseDir, "vm", "agents"));
  const guestAgentProbe = missingGuestAgent.pipe(provideHost);
  const runtimeRoot = yield* vmRuntimeRoot;
  const ownerStartTime = yield* processIdentity(pid);
  // Shutdown stops a unit ordered before the server only once the server has stopped, so the
  // server's stop can hibernate it first.
  const stopsAfter = yield* ownUserUnit;
  const userManagerSocket = managerSocket(environment);

  /**
   * Deletes what a killed save left in a stopped VM's directory. Without `vmstate` nothing can
   * restore it, whatever `vmstate.pending` holds, and only the disk and layer are still needed.
   */
  const dropPartialSnapshot = Effect.fn("VmRuntime.dropPartialSnapshot")(
    function* (directory: string) {
      const hibernation = path.join(directory, IN_DIRECTORY.hibernation);
      if (!(yield* fs.exists(hibernation))) return;
      if (yield* fs.exists(path.join(directory, IN_DIRECTORY.snapshot.state))) return;
      yield* fs.remove(hibernation, { recursive: true, force: true });
      for (const name of BOOT_LINKS) {
        yield* fs.remove(path.join(directory, IN_DIRECTORY[name]), { force: true });
      }
      yield* Effect.logInfo("Dropped a VM snapshot whose save was cut short", { directory });
    },
    (effect, directory) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not drop a VM snapshot whose save was cut short", {
            directory,
            cause,
          }),
        ),
      ),
  );

  /**
   * The same for slots without a record: earlier servers removed the record and kept the files,
   * and the expiry sweep can't tell which thread a slot belongs to until that thread is used.
   */
  const sweepPartialSnapshots = Effect.fnUntraced(function* (
    threadsDirectory: string,
    slots: VmSlots,
  ) {
    // Unsure counts as there: the files stay.
    const missing = (...relative: ReadonlyArray<string>) =>
      fs.exists(path.join(threadsDirectory, ...relative)).pipe(
        Effect.map((found) => !found),
        Effect.orElseSucceed(() => false),
      );
    const names = yield* fs.readDirectory(threadsDirectory).pipe(Effect.orElseSucceed(() => []));
    const partial = yield* Effect.filter(names, (name) =>
      Effect.gen(function* () {
        if (yield* missing(name, IN_DIRECTORY.hibernation)) return false;
        // In this order: a restore writes its record before it deletes `vmstate`.
        return (
          (yield* missing(name, IN_DIRECTORY.snapshot.state)) && (yield* missing(name, RECORD_FILE))
        );
      }),
    );
    if (partial.length === 0) return;
    const checked = yield* Effect.all([units.list("f10-vm-*"), slots.read]).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(
          "Kept VM snapshots whose saves were cut short: could not check their VMs",
          {
            cause,
          },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(checked)) return;
    const [listed, assigned] = checked.value;
    const loaded = new Set(listed.map((unit) => unit.name));
    const unitOf = new Map(
      Array.from(assigned, ([vm, slot]) => [formatSlot(slot), vmUnitName(vm)] as const),
    );
    for (const name of partial) {
      const directory = path.join(threadsDirectory, name);
      const unit = unitOf.get(name);
      if (unit === undefined || loaded.has(unit)) {
        yield* Effect.logWarning(
          "Kept a VM snapshot whose save was cut short: its VM may still run",
          { directory, unit },
        );
      } else {
        yield* dropPartialSnapshot(directory);
      }
    }
  });

  for (const home of homes) {
    // The isolated home only where it was ever set up.
    if (
      home.level !== "contained" &&
      !(yield* fs.exists(home.threads).pipe(Effect.orElseSucceed(() => false)))
    ) {
      continue;
    }
    // A server that died with its VMs left their grants; its records name them, as they are
    // written before any grant.
    const setfacl =
      home.slots === undefined ? undefined : yield* findHostTool("setfacl", environment.PATH);
    const access = setfacl === undefined ? undefined : yield* makeVmAccess(setfacl);
    yield* reapOrphans({
      threadsDirectory: home.threads,
      runtimeRoot,
      units,
      pattern: "f10-vm-*",
      cleanUp: Effect.fnUntraced(function* (directory) {
        if (access !== undefined) {
          yield* access.revokeVm(vmFilesIn(directory)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not revoke a stopped VM's file access", {
                directory,
                cause,
              }),
            ),
          );
        }
        yield* dropPartialSnapshot(directory);
      }),
    });
    if (home.slots !== undefined) yield* sweepPartialSnapshots(home.threads, home.slots);
  }
  yield* userLayers.sweep;

  const threads = new Map<VmId, ThreadEntry>();
  const changes = yield* PubSub.unbounded<VmId>();
  const setupRemakes = yield* PubSub.sliding<VmSetupRemake>(256);
  const freshStarts = yield* PubSub.sliding<VmFreshStarted>(256);
  const usedCids = new Set<number>();

  const entryFor = (vmId: VmId): ThreadEntry => {
    let entry = threads.get(vmId);
    if (entry === undefined) {
      entry = {
        vmId,
        lock: Semaphore.makeUnsafe(1),
        persistent: new Set(),
        pulls: Semaphore.makeUnsafe(1),
        transition: undefined,
        waitingFor: undefined,
        imageProgress: undefined,
        vm: undefined,
        failure: undefined,
      };
      threads.set(vmId, entry);
    }
    return entry;
  };

  // Names the VM's unit and its slot map entry, which thread directory names don't fit.
  const hostId = (vmId: VmId) => shortHash(`${config.stateDir}\0${vmId}`);
  // The VM that makes a setup image for a thread's start: no thread id contains a NUL.
  const setupBuildId = (vmId: VmId) => VmId.make(`\0setup\0${vmId}`);

  /** A thread's paths in `home`. Isolated, its directory is named after its slot. */
  const pathsFor = (vmId: VmId, home: VmHome, slot?: number): ThreadPaths => {
    const id = hostId(vmId);
    const placed = home.slots === undefined ? undefined : slot;
    const directory =
      placed !== undefined
        ? path.join(home.threads, formatSlot(placed))
        : path.join(home.threads, threadDirectoryName(vmId));
    // As `vmRuntimeLink` names it from the unit.
    const runtime = path.join(runtimeRoot, id);
    const vsock = path.join(runtime, path.basename(IN_DIRECTORY.vsock));
    const hibernation = path.join(directory, "hibernation");
    const inDirectory = (relative: string) => path.join(directory, relative);
    return {
      home,
      slot: placed,
      directory,
      dataDisk: inDirectory(IN_DIRECTORY.dataDisk),
      layer: inDirectory(IN_DIRECTORY.layer),
      setup: inDirectory(IN_DIRECTORY.setup),
      setupHome: inDirectory(IN_DIRECTORY.setupHome),
      bootLinks: {
        kernel: inDirectory(IN_DIRECTORY.kernel),
        rootfs: inDirectory(IN_DIRECTORY.rootfs),
        agent: inDirectory(IN_DIRECTORY.agent),
        claude: inDirectory(IN_DIRECTORY.claude),
        userConfig: inDirectory(IN_DIRECTORY.userConfig),
      },
      serialLog: inDirectory(IN_DIRECTORY.serialLog),
      firecrackerLog: inDirectory(IN_DIRECTORY.firecrackerLog),
      record: inDirectory(RECORD_FILE),
      deleted: inDirectory("deleted"),
      unstopped: inDirectory("unstopped"),
      hibernation,
      snapshot: {
        state: inDirectory(IN_DIRECTORY.snapshot.state),
        memory: inDirectory(IN_DIRECTORY.snapshot.memory),
      },
      pendingState: inDirectory(IN_DIRECTORY.pendingState),
      inputs: path.join(hibernation, "inputs"),
      run: inDirectory(IN_DIRECTORY.run),
      unit: vmUnitName(id),
      runtime,
      apiSocket: path.join(runtime, RUN_SOCKETS.api),
      vsock,
      proxySocket: `${vsock}_${PROXY_VSOCK_PORT}`,
    };
  };

  const publish = (vmId: VmId) => PubSub.publish(changes, vmId).pipe(Effect.asVoid);

  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  /** The thread's paths in `home`'s directory `name`: slotted, the name is its slot. */
  const pathsNamed = (vmId: VmId, home: VmHome, name: string) =>
    pathsFor(vmId, home, home.slots === undefined ? undefined : Number(name));

  /** The thread's paths in its slot of `home`, when it has one whose directory exists. */
  const slotted = Effect.fnUntraced(function* (vmId: VmId, home: VmHome) {
    if (home.slots === undefined) return undefined;
    const slot = yield* home.slots.lookup(hostId(vmId)).pipe(Effect.orElseSucceed(Option.none));
    const placed = Option.isSome(slot) ? pathsFor(vmId, home, slot.value) : undefined;
    return placed !== undefined && (yield* exists(placed.directory)) ? placed : undefined;
  });

  /** The thread's paths where its directory is: its isolated slot, else its contained directory. */
  const locate = Effect.fnUntraced(function* (vmId: VmId) {
    return (yield* slotted(vmId, isolatedHome)) ?? pathsFor(vmId, userHome);
  });

  const deriveState = Effect.fnUntraced(function* (vmId: VmId): Effect.fn.Return<VmState> {
    const entry = threads.get(vmId);
    if (entry?.transition !== undefined) {
      return {
        status: entry.transition,
        ...(entry.waitingFor === undefined ? {} : { waitingFor: entry.waitingFor }),
        ...(entry.imageProgress === undefined ? {} : { imageProgress: entry.imageProgress }),
      };
    }
    if (entry?.vm !== undefined) {
      return { status: "running", isolation: entry.vm.paths.home.level };
    }
    const paths = yield* locate(vmId);
    const hasDisk = yield* exists(paths.dataDisk);
    const failure = entry?.failure === undefined ? {} : { failure: entry.failure };
    const hibernated = hasDisk && (yield* exists(paths.snapshot.state));
    const deleted = !hasDisk && (yield* exists(paths.deleted));
    return {
      status: hasDisk ? "stopped" : "absent",
      ...(hibernated ? { hibernated } : {}),
      ...(deleted ? { deleted } : {}),
      ...(hasDisk ? { isolation: paths.home.level } : {}),
      ...failure,
    };
  });

  const allocateCid = () => {
    let cid = 3;
    while (usedCids.has(cid)) cid += 1;
    usedCids.add(cid);
    return cid;
  };

  const runTool = Effect.fn("VmRuntime.runTool")(function* (
    step: "mkfs.ext4" | "mksquashfs",
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(command, args, { env: { PATH: "/usr/bin:/bin" }, extendEnv: false }),
    );
    if (exitCode !== 0) return yield* new VmHostStepError({ step, exitCode });
  });

  // An empty file system: the guest image's init lays out its folders on first boot.
  const createDisk = Effect.fn("VmRuntime.createDisk")(function* (
    paths: ThreadPaths,
    tools: VmHostTools,
    diskGib: number,
  ) {
    const pending = `${paths.dataDisk}.pending`;
    yield* fs.remove(pending, { force: true });
    // Sized first, mkfs discards it and trusts the zeros, so neither it nor the guest's lazy init
    // writes the inode tables (about 320 MiB at 20 GiB); a small, unzeroed journal for the same.
    yield* fs.writeFile(pending, new Uint8Array(), { mode: 0o600 });
    yield* fs.truncate(pending, diskGib * 1024 ** 3);
    yield* runTool("mkfs.ext4", tools.mkfsExt4, [
      "-q",
      "-E",
      "lazy_journal_init=1",
      "-J",
      "size=32",
      "-L",
      "t3-data",
      pending,
    ]);
    yield* fs.rename(pending, paths.dataDisk);
  });

  /** The guest mounts one under `/workspace`, and a login VM has no project to show there. */
  const createEmptyLayer = Effect.fn("VmRuntime.createEmptyLayer")(function* (
    paths: ThreadPaths,
    tools: VmHostTools,
  ) {
    const empty = yield* fs.makeTempDirectoryScoped({
      directory: paths.directory,
      prefix: "empty-",
    });
    yield* fs.remove(paths.layer, { force: true });
    yield* runTool("mksquashfs", tools.mksquashfs, [empty, paths.layer, "-quiet", "-no-progress"]);
    yield* fs.chmod(paths.layer, 0o444);
  }, Effect.scoped);

  /**
   * Firecracker refuses to bind over a socket a crash left, and opens its logs without truncating
   * them. The host reaches the sockets through a short link in a runtime directory only we can enter.
   * Isolated, the logs exist before the grant, so the VM's uid can open them. Under Landlock,
   * Firecracker can't unlink a stale socket either, so `run` starts empty every time.
   */
  const prepareRunDirectory = Effect.fn("VmRuntime.prepareRunDirectory")(function* (
    paths: ThreadPaths,
  ) {
    if (encoder.encode(paths.proxySocket).length > MAX_UNIX_SOCKET_PATH) {
      return yield* new VmHostStepError({ step: "socket-path" });
    }
    // What an isolated VM's uid made there before it lost write access may be out of the user's
    // reach: it goes aside.
    yield* fs
      .remove(paths.run, { recursive: true, force: true })
      .pipe(
        Effect.catch(() =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => fs.rename(paths.run, `${paths.run}.stale-${now}`)),
          ),
        ),
      );
    yield* fs.makeDirectory(paths.run, { mode: 0o700 });
    for (const log of [paths.serialLog, paths.firecrackerLog]) {
      yield* fs.writeFile(log, new Uint8Array(), { mode: 0o600 });
    }
    yield* fs.makeDirectory(runtimeRoot, { recursive: true, mode: 0o700 });
    const root = yield* fs.lstat(runtimeRoot);
    const ownedByUs = Option.getOrUndefined(root.uid) === userId;
    if (root.type !== "Directory" || !ownedByUs || (root.mode & 0o077) !== 0) {
      return yield* new VmHostStepError({ step: "runtime-directory" });
    }
    yield* fs.remove(paths.runtime, { recursive: true, force: true });
    yield* fs.symlink(paths.run, paths.runtime);
  });

  /** Once an isolated VM stops: none of its files is its uid's any more. */
  const revokeSlotUid = (vm: {
    readonly paths: ThreadPaths;
    readonly slotUid: SlotUid | undefined;
  }) =>
    vm.slotUid === undefined
      ? Effect.void
      : vm.slotUid.access.revokeVm(vm.slotUid.files).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not revoke a stopped VM's file access", {
              unit: vm.paths.unit,
              cause,
            }),
          ),
        );

  /**
   * A guest that broke out could swap a socket for a link to one of the user's, which the server
   * would then connect to: once Firecracker bound both, and before the guest runs, its uid can't
   * change anything in `run`.
   */
  const restrictRun = (paths: ThreadPaths, slotUid: SlotUid | undefined) =>
    slotUid === undefined
      ? Effect.void
      : slotUid.access.restrictRun(paths.run, [RUN_SOCKETS.api, RUN_SOCKETS.vsock], slotUid.ids);

  /** The proxy socket's default ACL names the VM's uid, which only a group mode of rwx lets in. */
  const openProxySocket = (paths: ThreadPaths, slotUid: SlotUid | undefined) =>
    slotUid === undefined ? Effect.void : fs.chmod(paths.proxySocket, 0o770);

  // A snapshot is only valid over the disk as the guest left it, so none may outlive a cold boot.
  const discardHibernation = (paths: ThreadPaths) =>
    fs.remove(paths.hibernation, { recursive: true, force: true });

  const dropBootLinks = (paths: ThreadPaths) =>
    Effect.forEach(BOOT_LINKS, (name) => fs.remove(paths.bootLinks[name], { force: true }), {
      discard: true,
    });

  // A stopped VM without a snapshot keeps only its disk and layer: the next boot links the files
  // it boots over afresh.
  const discardStopped = (paths: ThreadPaths) =>
    discardHibernation(paths).pipe(Effect.andThen(dropBootLinks(paths)));

  /**
   * Ends a VM's unit and waits for it to go. While the server itself stops, a stop job would queue
   * behind the server's own unit, so the stop then skips the unit's ordering and isn't waited on;
   * Firecracker has no SIGTERM handler, so the stop ends it at once.
   */
  const endUnit = Effect.fnUntraced(function* (
    unit: string,
    exited: Deferred.Deferred<UnitState | undefined>,
  ) {
    const ending = units.stop(unit, { wait: shutdownDeadline === undefined });
    yield* ending.pipe(
      Effect.catch((cause) => Effect.logWarning("Could not stop a VM's unit", { unit, cause })),
    );
    const gone = yield* Deferred.await(exited).pipe(Effect.timeoutOption(UNIT_EXIT_TIMEOUT));
    if (Option.isNone(gone)) yield* Effect.logWarning("A VM's unit did not stop", { unit });
  });

  // A paused guest never sees the shutdown request, so it is killed straight away. Any stop but a
  // hibernate drops `memory`: the guest ran on past it, so it no longer matches the disk.
  const stopVm = Effect.fn("VmRuntime.stopVm")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    how: "graceful" | "kill" | "hibernated" = "graceful",
  ) {
    vm.stopping = true;
    entry.transition = "stopping";
    yield* publish(entry.vmId);
    const timer = vm.idleTimer;
    vm.idleTimer = undefined;
    if (timer !== undefined) yield* Fiber.interrupt(timer);
    const exitedInTime =
      how === "graceful" &&
      vm.paused === undefined &&
      (yield* requestReboot(vm.paths.apiSocket, vm.agent))
        ? Option.isSome(yield* Deferred.await(vm.exited).pipe(Effect.timeoutOption(GRACEFUL_STOP)))
        : false;
    if (!exitedInTime) yield* endUnit(vm.paths.unit, vm.exited);
    yield* Scope.close(vm.scope, Exit.void);
    yield* revokeSlotUid(vm);
    const record = yield* readRecord(vm.paths.record);
    if (Option.isSome(record)) {
      yield* removeRecord({ file: vm.paths.record, record: record.value, runtimeRoot });
    }
    yield* fs.remove(vm.paths.runtime, { recursive: true, force: true }).pipe(Effect.ignore);
    if (how !== "hibernated") {
      yield* discardStopped(vm.paths).pipe(Effect.ignore);
      yield* losePersistent(entry);
    }
    usedCids.delete(vm.guestCid);
    if (entry.vm === vm) entry.vm = undefined;
    entry.transition = undefined;
    yield* publish(entry.vmId);
  }, Effect.uninterruptible);

  // Their VM stopped without a snapshot to resume them from.
  const losePersistent = (entry: ThreadEntry) =>
    Effect.forEach(
      Array.from(entry.persistent),
      (process) =>
        Effect.suspend(() => {
          process.holder.vm = undefined;
          return process.child.lose;
        }),
      { discard: true },
    );

  const withLock = <A, E, R>(entry: ThreadEntry, effect: Effect.Effect<A, E, R>) =>
    Semaphore.withPermit(entry.lock, effect);

  // Another server sharing the T3 home may run it; only its record says so. When systemd can't
  // be asked, it counts as running.
  const isRunning = Effect.fnUntraced(function* (vmId: VmId, paths: ThreadPaths) {
    if (threads.get(vmId)?.vm !== undefined) return true;
    const record = yield* readRecord(paths.record);
    if (Option.isNone(record)) return false;
    return yield* units.read(record.value.unit).pipe(
      Effect.map((state) => state !== undefined),
      Effect.orElseSucceed(() => true),
    );
  });

  const vmstateTime = (paths: ThreadPaths) =>
    fs.stat(paths.snapshot.state).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );

  // A name only resolves to the thread whose lock guards it: `id-<hash>` names and slots belong
  // to threads this server knows, any other valid name is its thread's id.
  const threadIdOf = (home: VmHome, known: ReadonlyMap<string, VmId>, name: string) =>
    known.get(name) ??
    (home.slots === undefined && isVmId(name) && threadDirectoryName(name) === name
      ? name
      : undefined);

  const hibernationUsage = Effect.fnUntraced(function* (
    home: VmHome,
    known: ReadonlyMap<string, VmId>,
    name: string,
  ) {
    const vmId = threadIdOf(home, known, name);
    const hibernation = path.join(home.threads, name, "hibernation");
    const files = yield* fs.readDirectory(hibernation).pipe(Effect.option);
    if (Option.isNone(files)) return [];
    let allocated = 0;
    for (const file of files.value) {
      const info = yield* fs.stat(path.join(hibernation, file)).pipe(Effect.option);
      if (Option.isSome(info)) {
        allocated += Number(Option.getOrElse(info.value.blocks, () => 0)) * 512;
      }
    }
    const paths = vmId === undefined ? undefined : pathsNamed(vmId, home, name);
    const usage: ScannedUsage = {
      home,
      directory: name,
      vmId,
      allocated,
      hibernatedAt: paths === undefined ? undefined : yield* vmstateTime(paths),
      droppable: vmId !== undefined && paths !== undefined && !(yield* isRunning(vmId, paths)),
    };
    return [usage];
  });

  /** The directory names of the threads this server knows: slotted, their slots. */
  const knownNames = Effect.fnUntraced(function* (home: VmHome) {
    const slots = home.slots;
    if (slots === undefined) {
      return new Map(Array.from(threads.keys(), (id) => [threadDirectoryName(id), id]));
    }
    const byVm = new Map(Array.from(threads.keys(), (id) => [hostId(id), id]));
    const assigned = yield* slots.read.pipe(Effect.orElseSucceed(() => new Map<string, number>()));
    return new Map(
      Array.from(assigned).flatMap(([vm, slot]) => {
        const vmId = byVm.get(vm);
        return vmId === undefined ? [] : [[formatSlot(slot), vmId] as const];
      }),
    );
  });

  // Per home: each is its own file system.
  const hibernationUsages = (home: VmHome) =>
    knownNames(home).pipe(
      Effect.flatMap((known) =>
        fs.readDirectory(home.threads).pipe(
          Effect.orElseSucceed(() => []),
          Effect.flatMap((names) =>
            Effect.forEach(names, (name) => hibernationUsage(home, known, name), {
              concurrency: 8,
            }),
          ),
          Effect.map((usages) => usages.flat()),
        ),
      ),
    );

  // Never waits for another thread's lock: one that holds it is starting or hibernating, and a
  // hibernate holding its own lock would deadlock with another doing the same.
  const dropSnapshot = (usage: ScannedUsage, reason: "expired" | "disk-space") => {
    const vmId = usage.vmId;
    if (vmId === undefined) return Effect.succeed(false);
    const paths = pathsNamed(vmId, usage.home, usage.directory);
    return Semaphore.withPermitsIfAvailable(
      entryFor(vmId).lock,
      1,
    )(
      Effect.gen(function* () {
        // It may have restored, or restored and hibernated again, since it was measured.
        const unchanged =
          !(yield* isRunning(vmId, paths)) && (yield* vmstateTime(paths)) === usage.hibernatedAt;
        if (!unchanged) return false;
        yield* discardStopped(paths).pipe(Effect.ensuring(publish(vmId)));
        yield* losePersistent(entryFor(vmId));
        yield* Effect.logInfo("Dropped a hibernated VM's snapshot", { vmId, reason });
        return true;
      }),
    ).pipe(
      Effect.map(Option.getOrElse(() => false)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not drop a hibernated VM's snapshot", { vmId, cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
  };

  const expireHibernations = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const usages = (yield* Effect.forEach(homes, hibernationUsages)).flat();
    yield* Effect.forEach(expiredHibernations(usages, now), (usage) =>
      dropSnapshot(usage, "expired"),
    );
  });

  // Snapshots being written, by thread directory path: each may grow its directory to its VM's memory size,
  // and the disk shows only what it wrote so far, so VMs hibernating at once would each claim
  // the same space.
  const reservedRoom = new Map<
    string,
    { readonly bytes: number; readonly allocatedBefore: number }
  >();
  const roomLock = Semaphore.makeUnsafe(1);
  // Set once the server starts stopping; no VM starts after it.
  let shutdownDeadline: number | undefined;

  /**
   * Under the hibernating thread's lock; false when its snapshot doesn't fit even so. Once it
   * fits, the room stays reserved until the hibernate releases it.
   */
  const makeHibernationRoom = Effect.fnUntraced(function* (vmId: VmId, vm: RunningVm) {
    const home = vm.paths.home;
    const directory = path.basename(vm.paths.directory);
    const scanned = yield* hibernationUsages(home);
    const allocatedOf = (name: string) =>
      scanned.find((usage) => usage.directory === name)?.allocated ?? 0;
    // Only this home's: another file system's free space is its own.
    const reserved = Array.from(reservedRoom).flatMap(([full, reservation]) =>
      path.dirname(full) === home.threads && full !== vm.paths.directory
        ? [[path.basename(full), reservation] as const]
        : [],
    );
    let usages: ReadonlyArray<ScannedUsage> = [
      ...scanned.map((usage) => {
        const reservation = reservedRoom.get(path.join(home.threads, usage.directory));
        return reservation === undefined
          ? usage
          : { ...usage, allocated: Math.max(usage.allocated, reservation.bytes) };
      }),
      ...reserved
        .filter(([name]) => !scanned.some((usage) => usage.directory === name))
        .map(([name, reservation]) => ({
          home,
          directory: name,
          vmId: undefined,
          allocated: reservation.bytes,
          hibernatedAt: undefined,
          droppable: false,
        })),
    ];
    const disk = yield* Effect.tryPromise({
      try: () => NodeFSP.statfs(home.threads),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "statfs",
          pathOrDescriptor: home.threads,
          cause,
        }),
    });
    // What a reservation already wrote is gone from the free space; only the rest is still to come.
    let freeBytes = reserved.reduce(
      (free, [name, reservation]) =>
        free - Math.max(0, reservation.bytes - (allocatedOf(name) - reservation.allocatedBefore)),
      disk.bavail * disk.bsize,
    );
    while (true) {
      const plan = planHibernationRoom({
        usages,
        directory,
        memoryBytes: vm.memoryBytes,
        freeBytes,
      });
      const next = plan.evict[0];
      if (next === undefined) {
        if (!plan.fits) {
          yield* Effect.logWarning("No room on disk to hibernate a VM", { vmId, freeBytes });
        } else {
          reservedRoom.set(vm.paths.directory, {
            bytes: vm.memoryBytes,
            allocatedBefore: allocatedOf(directory),
          });
        }
        return plan.fits;
      }
      // One whose lock is taken stays and counts; the next oldest goes instead.
      const dropped = yield* dropSnapshot(next, "disk-space");
      if (dropped) freeBytes += next.allocated;
      usages = dropped
        ? usages.filter((usage) => usage !== next)
        : usages.map((usage) => (usage === next ? { ...usage, droppable: false } : usage));
    }
  }, Semaphore.withPermit(roomLock));

  /**
   * An isolated VM can't create files in `hibernation`: the server makes the ones its snapshot
   * writes, keeping a memory file that is the next diff's base, and grants them to it.
   */
  const snapshotFiles = Effect.fnUntraced(function* (vm: RunningVm, hasBase: boolean) {
    const slotUid = vm.slotUid;
    if (slotUid === undefined) return;
    const paths = vm.paths;
    if (!hasBase) yield* fs.writeFile(paths.snapshot.memory, new Uint8Array(), { mode: 0o600 });
    yield* fs.writeFile(paths.pendingState, new Uint8Array(), { mode: 0o600 });
    yield* slotUid.access.grantSnapshot(slotUid.files, slotUid.ids);
  });

  /**
   * Snapshots a VM's memory and stops it, so what the agent left running survives. A restore resets
   * vsock, so an idle VM with leases or proxied guest connections keeps running; persistent
   * processes are reattached after it. Under the thread's lock.
   */
  const hibernate = Effect.fn("VmRuntime.hibernate")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    reason: "idle" | "shutdown",
  ) {
    const vmId = entry.vmId;
    yield* Effect.annotateCurrentSpan({ vmId, reason });
    const paths = vm.paths;
    if (loginVmInstance(vmId) !== undefined) {
      // A sign-in renewed after a snapshot would be undone by restoring it.
      if (reason === "idle" && vm.leases > 0) return;
      yield* stopVm(entry, vm);
      return yield* fs.remove(paths.unstopped, { force: true }).pipe(Effect.ignore);
    }
    const inUse = () => reason === "idle" && (vm.leases > 0 || vm.proxyConnections.open > 0);
    // A shutdown has no time for a graceful stop within its limit.
    const stopHow = reason === "shutdown" ? "kill" : "graceful";
    // A cold boot after a failed restore then finds the disk as a clean shutdown leaves it.
    yield* runHelperCommand(vm, ["sync"], "exec").pipe(
      Effect.timeout(GUEST_SYNC_TIMEOUT),
      Effect.ignore,
    );
    // Their processes would outlive the restore, beside the ones recovery starts in their place.
    if (reason === "shutdown" && vm.sessions.size + entry.persistent.size > 0) {
      yield* Effect.forEach(
        [...vm.sessions, ...Array.from(entry.persistent, (process) => process.child)],
        (process) => process.signal("SIGKILL").pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.timeout(GUEST_SYNC_TIMEOUT), Effect.ignore);
    }
    const agentSessions = yield* Effect.forEach(entry.persistent, ({ child }) => child.session);
    const nothingLeft = yield* runHelperCommand(
      vm,
      ["/bin/bash", "-c", GUEST_LEFTOVERS, "bash", ...agentSessions.flatMap((id) => id ?? [])].map(
        String,
      ),
      "exec",
    ).pipe(
      Effect.timeout(GUEST_LEFTOVERS_TIMEOUT),
      Effect.map(({ code }) => code === NOTHING_LEFT),
      Effect.orElseSucceed(() => false),
    );
    const endVm = (how: Parameters<typeof stopVm>[2]) =>
      (nothingLeft
        ? fs.remove(paths.unstopped, { force: true }).pipe(Effect.ignore)
        : Effect.void
      ).pipe(Effect.andThen(stopVm(entry, vm, how)));
    const awake = yield* Deferred.make<void>();
    vm.paused = awake;
    const wake = Effect.suspend(() => {
      if (vm.paused === awake) vm.paused = undefined;
      return Deferred.succeed(awake, undefined);
    });
    const dropPending = fs.remove(paths.pendingState, { force: true }).pipe(Effect.ignore);
    // Firecracker resets vsock as it starts a snapshot, made or not: a VM that runs on after it
    // must reattach its persistent processes, or the guest agent reaps them.
    let vsockReset = false;
    const releaseRoom = Effect.sync(() => reservedRoom.delete(paths.directory));

    yield* Effect.gen(function* () {
      // A paused guest opens nothing new; a request from here on waits for the outcome.
      const paused = !vm.stopping && (yield* setVmPaused(paths.apiSocket, true));
      const idle = paused && !inUse();
      if (idle) yield* Effect.logDebug("Snapshotting a VM", { vmId, reason });
      const created =
        idle &&
        (yield* makeHibernationRoom(vmId, vm).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not measure the room to hibernate a VM", {
              vmId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        )) &&
        (yield* fs.makeDirectory(paths.hibernation, { recursive: true, mode: 0o700 }).pipe(
          Effect.andThen(fs.writeFileString(paths.inputs, vm.inputs, { mode: 0o600 })),
          Effect.andThen(fs.exists(paths.snapshot.memory)),
          Effect.tap((hasBase) => snapshotFiles(vm, hasBase)),
          Effect.tap(() =>
            Effect.sync(() => {
              vsockReset = true;
            }),
          ),
          // A diff without its base would restore a guest missing every page it left out.
          Effect.flatMap((hasBase) =>
            createSnapshot(
              paths.apiSocket,
              { state: IN_VM.pendingState, memory: IN_VM.snapshot.memory },
              vm.memoryBase && !hasBase ? "Full" : vm.snapshotType,
            ).pipe(
              // Cut off part way, it may have consumed the dirty bitmap the next diff needs.
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) && exit.value
                  ? Effect.void
                  : Effect.sync(() => {
                      vm.snapshotType = "Full";
                    }),
              ),
            ),
          ),
          Effect.orElseSucceed(() => false),
        ));
      if (created) vm.memoryBase = true;
      // Another stop is ending the VM.
      if (vm.stopping) return yield* discardHibernation(paths).pipe(Effect.ignore);
      if (created && !inUse()) {
        // Whole, so a shutdown's time limit never leaves a kept snapshot of a VM still running.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            vm.stopping = true;
            // The guest never runs again, so the snapshot matches the disk it leaves.
            const kept = yield* fs.rename(paths.pendingState, paths.snapshot.state).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Could not keep a hibernated VM's snapshot", { vmId, cause }),
              ),
              Effect.isSuccess,
            );
            yield* endVm(kept ? "hibernated" : "kill");
            if (kept && reason === "idle") yield* Effect.logInfo("Hibernated an idle VM", { vmId });
          }),
        );
      }
      yield* dropPending;
      if (idle && !created) {
        vm.snapshotType = "Full";
        yield* discardHibernation(paths).pipe(Effect.ignore);
      }
      // Also after a failed pause, which may have paused it anyway.
      const resumed = yield* setVmPaused(paths.apiSocket, false);
      if (paused && !resumed) {
        yield* Effect.logWarning("Could not resume a VM after a hibernate; stopping it", {
          vmId,
        });
        return yield* endVm(stopHow);
      }
      yield* wake;
      // As the idle stop did before hibernation; a VM in use retries at its next idle timeout.
      if ((!paused || (idle && !created)) && !inUse()) {
        yield* Effect.logWarning("Could not hibernate a VM; stopping it", { vmId, reason });
        return yield* endVm(stopHow);
      }
      if (vsockReset) yield* reattachPersistent(entry, vm);
      yield* Effect.logInfo("Kept an idle VM running: it has open sessions or connections", {
        vmId,
        sessions: vm.leases,
        connections: vm.proxyConnections.open,
      });
      yield* scheduleIdleStop(entry, vm);
    }).pipe(Effect.ensuring(Effect.andThen(releaseRoom, wake)));
  });

  // `delay` replaces a timer already running; without it the idle timeout applies.
  const scheduleIdleStop = Effect.fnUntraced(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    delay?: Duration.Duration,
  ): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    if (vm.leases > 0 || vm.stopping) return;
    const running = vm.idleTimer;
    if (running !== undefined) {
      if (delay === undefined) return;
      vm.idleTimer = undefined;
      yield* Fiber.interrupt(running);
    }
    const settings = yield* config.settings;
    vm.idleTimer = yield* Effect.sleep(delay ?? Duration.minutes(settings.idleTimeoutMinutes)).pipe(
      // From here on a new lease no longer interrupts this fiber; the check under the lock decides.
      Effect.andThen(
        Effect.sync(() => {
          vm.idleTimer = undefined;
        }),
      ),
      Effect.andThen(
        withLock(
          entry,
          Effect.suspend(() =>
            entry.vm === vm && vm.leases === 0 && !vm.stopping
              ? hibernate(entry, vm, "idle")
              : Effect.void,
          ),
        ),
      ),
      // Closes after the server stop, which then waits on the lock instead of interrupting it.
      Effect.forkIn(vmsScope),
    );
  });

  const acquireLease = (vm: RunningVm) =>
    Effect.suspend(() => {
      vm.leases += 1;
      const timer = vm.idleTimer;
      vm.idleTimer = undefined;
      return timer === undefined ? Effect.void : Fiber.interrupt(timer);
    });

  const releaseLease = (entry: ThreadEntry, vm: RunningVm) =>
    Effect.suspend(() => {
      vm.leases -= 1;
      return scheduleIdleStop(entry, vm);
    });

  // Called holding a lease: a request that meets a hibernate waits for it, and its lease makes
  // the hibernate resume the VM unless the VM was already stopping.
  const awaitRunning = (entry: ThreadEntry, vm: RunningVm) =>
    Effect.suspend(() => (vm.paused === undefined ? Effect.void : Deferred.await(vm.paused))).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          entry.vm === vm && !vm.stopping
            ? Effect.void
            : Effect.fail(new VmNotRunningError({ vmId: vm.vmId })),
        ),
      ),
    );

  /**
   * Starts Firecracker's transient unit through the launcher, with its exit watch in place. The
   * record names the unit before it starts, and before the isolated VM's grant, so a restarted
   * server always finds both to reap and revoke.
   */
  const startUnit = Effect.fnUntraced(function* (
    paths: ThreadPaths,
    firecracker: string,
    owner: string,
    slotUid: SlotUid | undefined,
    launch: VmLaunch,
    writableSetup = false,
  ) {
    const level = paths.home.level;
    const launcher = launch.launcher;
    // KeyringMode: the user manager's default links the user's keyrings into the unit's. MainPID
    // is the launcher's (isolated, then bwrap's), not Firecracker's: nothing here reads it, and a
    // stop ends the whole unit.
    const transient = (argv: ReadonlyArray<string>, sandbox: UnitSandbox) =>
      units.startTransient(paths.unit, {
        execStart: vmExecStart(argv),
        workingDirectory: paths.directory,
        before: stopsAfter === undefined ? undefined : [stopsAfter],
        description: VM_UNIT_DESCRIPTION,
        sandbox,
      });
    let starting: Effect.Effect<void, SystemdUnitError>;
    if (launcher === undefined || (level === "isolated" && slotUid === undefined)) {
      return yield* new VmHostStepError({ step: "launcher" });
    } else if (level === "isolated" && slotUid !== undefined) {
      starting = transient(
        [
          launcher,
          ...launcherArguments({
            level,
            slot: slotUid.slot,
            slotDirectory: paths.directory,
            firecracker,
            bwrap: launch.bwrap,
            writableSetup,
          }),
        ],
        ISOLATED_UNIT_SANDBOX,
      );
    } else {
      starting = transient(
        [
          launcher,
          ...launcherArguments({
            level: "contained",
            slotDirectory: paths.directory,
            firecracker,
            writableSetup,
          }),
        ],
        {
          ...VM_UNIT_SANDBOX,
          KeyringMode: "private",
          ReadWritePaths: [paths.directory],
          // A user manager namespaces only inside a user namespace, here of the user's own uid.
          PrivateUsersEx: "self",
          RestrictNamespaces: true,
        },
      );
    }
    yield* writeRecord(paths.record, {
      version: 2,
      stateDir: config.stateDir,
      owner: { pid, startTime: owner },
      unit: paths.unit,
    });
    if (slotUid !== undefined) yield* slotUid.access.grantVm(slotUid.files, slotUid.ids);
    const exited = yield* Deferred.make<UnitState | undefined>();
    const watching = yield* Deferred.make<void, SystemdConnectError>();
    let started = false;
    // A removal before the unit was seen changing isn't its exit.
    let seen = false;
    const watch = yield* Effect.gen(function* () {
      const events = yield* units.watch(paths.unit);
      yield* Deferred.succeed(watching, undefined);
      // `Resync`: events may have been lost, so only a read tells whether it is still there.
      const ended = yield* events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event._tag === "Changed") seen = true;
          }),
        ),
        Stream.mapEffect((event) =>
          event._tag === "Removed"
            ? seen
              ? // A daemon-reload removes every unit and loads it again; only a read tells them apart.
                units.read(paths.unit).pipe(
                  Effect.map((state) =>
                    state !== undefined &&
                    state.activeState !== "inactive" &&
                    state.activeState !== "failed"
                      ? Option.none()
                      : Option.some(event.state ?? state),
                  ),
                  Effect.orElseSucceed(() => Option.some(event.state)),
                )
              : Effect.succeedNone
            : event._tag === "Resync" && started
              ? units.read(paths.unit).pipe(
                  Effect.map((state) =>
                    state === undefined ? Option.some(undefined) : Option.none(),
                  ),
                  Effect.orElseSucceed(() => Option.none()),
                )
              : Effect.succeedNone,
        ),
        Stream.filter(Option.isSome),
        Stream.runHead,
      );
      return Option.getOrUndefined(Option.flatten(ended));
    }).pipe(
      Effect.scoped,
      Effect.tapError((cause) => Deferred.fail(watching, cause)),
      Effect.catch((cause) =>
        Effect.logWarning("Lost the watch on a VM's unit", { unit: paths.unit, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
      Effect.flatMap((state) => Deferred.succeed(exited, state)),
      Effect.forkIn(vmsScope),
    );
    yield* Deferred.await(watching);
    yield* starting.pipe(Effect.onError(() => Fiber.interrupt(watch)));
    started = true;
    return exited;
  });

  /** Stops a unit a record names, unless another live server runs it; then drops the record. */
  const settlePrevious = Effect.fnUntraced(function* (vmId: VmId, paths: ThreadPaths) {
    const previous = yield* readRecord(paths.record);
    if (Option.isNone(previous)) return;
    const { owner: previousOwner, unit } = previous.value;
    const loaded = (yield* units.read(unit)) !== undefined;
    if (loaded && previousOwner.pid !== pid && (yield* isAlive(previousOwner))) {
      return yield* new VmInUseError({ vmId });
    }
    if (loaded) yield* units.stop(unit);
    yield* removeRecord({ file: paths.record, record: previous.value, runtimeRoot });
  });

  /**
   * Contained, the server makes the thread directory. An isolated one was made as its slot was
   * assigned (`placeInSlot`): it closes before anything goes in, and again at each start, in case a
   * server died before it did.
   */
  const ensureDirectory = Effect.fnUntraced(function* (
    paths: ThreadPaths,
    slotUid: SlotUid | undefined,
  ) {
    if (paths.home.level === "contained") {
      return yield* fs.makeDirectory(paths.directory, { recursive: true, mode: 0o700 });
    }
    if (slotUid === undefined || !(yield* exists(paths.directory))) {
      return yield* new VmHostStepError({ step: "thread-directory" });
    }
    yield* slotUid.access.revokeVm(slotUid.files);
  });

  /**
   * A contained VM going isolated moves into its slot by rename, on the same file system. Its
   * inodes and mtimes, which its snapshot's inputs record, stay, and so does its layer's link
   * count. Its record named a unit that no longer runs.
   */
  const moveIntoSlot = Effect.fnUntraced(function* (
    vmId: VmId,
    from: ThreadPaths,
    to: ThreadPaths,
  ) {
    const names = yield* fs.readDirectory(from.directory);
    for (const name of names) {
      const source = path.join(from.directory, name);
      if (name === RECORD_FILE || name === IN_DIRECTORY.run) {
        yield* fs.remove(source, { recursive: true, force: true });
      } else if (!(yield* exists(path.join(to.directory, name)))) {
        yield* fs.rename(source, path.join(to.directory, name));
      }
    }
    if (names.length > 0) {
      yield* Effect.logInfo("Moved a VM into its slot", { vmId, level: to.home.level });
    }
  });

  // In the background, so removing a large folder never holds up a start.
  const sweepImages = sweepImageFolders({ root: vmImagesDirectory(config.baseDir, path) }).pipe(
    provideHost,
    Effect.ignore,
    Effect.forkIn(layerScope),
    Effect.asVoid,
  );
  yield* sweepImages;

  /**
   * Where this start runs its VM: at the strongest level the host allows now (`isolationStatus`).
   * A thread whose disk lives at a stronger level never moves down to a weaker one.
   */
  const chooseHome = Effect.fnUntraced(function* (vmId: VmId, status: IsolationStatus) {
    const level = status.isolation.level;
    const home = level === undefined ? undefined : homeAt(level);
    if (home === undefined) {
      return yield* new VmBootError({
        vmId,
        stage: "start",
        detail: isolationRefusal(status.isolation),
      });
    }
    const located = yield* locate(vmId);
    const weaker =
      (yield* exists(located.dataDisk)) && LEVEL_RANK[located.home.level] < LEVEL_RANK[home.level];
    if (weaker) {
      return yield* new VmBootError({
        vmId,
        stage: "start",
        detail: `This thread's VM runs isolated, and VMs can only run ${home.level} here now. ${isolationRefusal(status.isolation)}`,
      });
    }
    return home;
  });

  // What a project's setup ran over: the image's recorded inputs, and the file itself, which a
  // rebuild from the same inputs replaces.
  const imageIdentity = Effect.fnUntraced(function* (rootfs: string) {
    const inputs = yield* fs
      .readFileString(`${rootfs}.inputs`)
      .pipe(Effect.orElseSucceed(() => ""));
    const info = yield* fs.stat(rootfs);
    return `${inputs}\0${Option.getOrUndefined(info.ino)} ${info.size} ${Option.getOrUndefined(info.mtime)?.getTime()}`;
  });

  const emptyThreadDirectory = Effect.fnUntraced(function* (paths: ThreadPaths) {
    if (!(yield* exists(paths.directory))) return;
    for (const name of yield* fs.readDirectory(paths.directory)) {
      yield* fs.remove(path.join(paths.directory, name), { recursive: true, force: true });
    }
  });

  const removeThreadDirectory = (paths: ThreadPaths) =>
    fs.remove(paths.directory, { recursive: true, force: true });

  /** A build VM's slot goes back once its directory is gone. */
  const freeBuildSlot = Effect.fnUntraced(function* (buildId: VmId, paths: ThreadPaths) {
    const slots = paths.home.slots;
    if (slots === undefined || paths.slot === undefined || (yield* exists(paths.directory))) return;
    yield* slots.freeSlot(hostId(buildId));
  });

  // A guest command as root in a setup VM: its exit code and the end of its output.
  const runAsRoot = Effect.fnUntraced(function* (
    agent: GuestAgent.GuestAgentTarget,
    command: ReadonlyArray<string>,
    stdin: string,
  ) {
    const child = yield* GuestAgent.open(agent, { command, env: SETUP_ENV, cwd: "/" });
    const tail = (stream: Stream.Stream<Uint8Array, GuestAgent.GuestAgentError>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (kept: string, chunk) => (kept + chunk).slice(-SETUP_OUTPUT_TAIL),
        ),
      );
    const [stdout, stderr, exit] = yield* Effect.all(
      [
        tail(child.stdout),
        tail(child.stderr),
        child
          .write(encoder.encode(stdin))
          .pipe(Effect.andThen(child.endInput), Effect.andThen(child.exit)),
      ],
      { concurrency: "unbounded" },
    );
    return { code: exit.code, stdout, output: `${stdout}${stderr}`.slice(-SETUP_OUTPUT_TAIL) };
  }, Effect.scoped);

  /**
   * Makes a project's setup image in a VM of its own, with `vmId`'s allowlist and credentials. The
   * guest writes it to a drive of its own; the host cuts that file to the length the guest reports
   * and never reads it.
   */
  const runSetup = Effect.fn("VmRuntime.runSetup")(function* (input: {
    readonly vmId: VmId;
    readonly home: VmHome;
    readonly files: VmHostFiles;
    readonly tools: VmHostTools;
    readonly settings: VmSettings;
    readonly launch: VmLaunch;
    /** In the store's build directory, as `output` is. */
    readonly workspace: string;
    readonly scripts: ReadonlyArray<ProjectSetupScript>;
    readonly output: string;
  }) {
    const { home, settings } = input;
    const owner = ownerStartTime;
    if (owner === undefined) return yield* new ProjectLayerError({ step: "setup" });
    // The thread's own: its start, under its lock, is the only one that builds with this id, and
    // deleting its VM removes one a stopped server left behind.
    const buildId = setupBuildId(input.vmId);
    const placed =
      home.slots !== undefined
        ? yield* placeInSlot(buildId, home, input.tools.setfacl, input.launch.probe).pipe(
            Effect.mapError((cause) => new ProjectLayerError({ step: "setup", cause })),
          )
        : { paths: pathsFor(buildId, home), slotUid: undefined };
    const paths = placed.paths;
    const output = path.join(paths.directory, IN_DIRECTORY.setup);
    // Its output is its own until it moves to the store; the image it boots over is shared.
    const slotUid =
      placed.slotUid === undefined
        ? undefined
        : {
            ...placed.slotUid,
            files: {
              ...placed.slotUid.files,
              readWrite: [...placed.slotUid.files.readWrite, output],
            },
          };
    const firecracker = input.files.firecracker;
    const agent = { path: paths.vsock, vsockPort: GuestAgent.GUEST_AGENT_PORT };
    const guestCid = allocateCid();
    const scope = yield* Scope.fork(vmsScope);
    let exited: Deferred.Deferred<UnitState | undefined> | undefined;
    // Cleaned up only once this server holds the build: another's is in use, never removed.
    let owned = false;
    // Sanitized here, so no log of the error holds the guest's raw output.
    const failed = ({
      output,
      ...failure
    }: {
      reason?: string;
      output?: string;
      exitCode?: number;
      setupProblem?: ProjectLayerError["setupProblem"];
    }) =>
      new ProjectLayerError({
        step: "setup",
        ...failure,
        ...(output === undefined ? {} : { output: sanitizeGuestOutput(output) }),
      });

    const build = Effect.gen(function* () {
      // Left by a server that stopped mid-build.
      yield* settlePrevious(buildId, paths);
      owned = true;
      // Emptied, not removed: an isolated build keeps its slot's directory, and so its slot.
      yield* emptyThreadDirectory(paths);
      yield* ensureDirectory(paths, slotUid);
      const sources = {
        kernel: input.files.kernel,
        rootfs: input.files.rootfs,
        agent: yield* agentDrives.ensure(input.tools.mksquashfs),
      };
      for (const name of ["kernel", "rootfs", "agent"] as const) {
        yield* fs.link(sources[name], paths.bootLinks[name]);
      }
      yield* fs.link(input.workspace, paths.layer);
      yield* createDisk(paths, input.tools, settings.diskGib);
      // As large as the scratch disk whose changes it holds, and sparse.
      yield* fs.writeFile(output, new Uint8Array(), { mode: 0o600 });
      yield* fs.truncate(output, settings.diskGib * 1024 ** 3);
      yield* prepareRunDirectory(paths);
      const unitExited = yield* startUnit(paths, firecracker, owner, slotUid, input.launch, true);
      exited = unitExited;
      const untilExit = <A>(effect: Effect.Effect<A>, gone: A) =>
        effect.pipe(
          Effect.raceFirst(Deferred.await(unitExited).pipe(Effect.as(gone))),
          Effect.timeoutOption(BOOT_TIMEOUT),
          Effect.map(Option.getOrElse(() => gone)),
        );
      // The guest's console, the only account of why; the host path to it would mean nothing.
      const notBooted = fs.readFileString(paths.serialLog).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((serial) =>
          Effect.fail(
            failed({ reason: "its VM did not start", output: serial.slice(-SETUP_OUTPUT_TAIL) }),
          ),
        ),
      );
      const apiUp = yield* untilExit(
        apiAnswers(paths.apiSocket).pipe(
          Effect.repeat({ until: (up) => up, schedule: Schedule.spaced("5 millis") }),
        ),
        false,
      );
      if (!apiUp) return yield* notBooted;
      if (proxyHandler !== undefined) {
        const server = yield* NodeSocketServer.make({ path: paths.proxySocket }).pipe(
          Scope.provide(scope),
        );
        yield* server
          .run((socket) =>
            proxyHandler({ vmId: input.vmId, socket, holdsVm: () => {}, setup: true }),
          )
          .pipe(Effect.ignore, Effect.forkIn(scope));
        yield* openProxySocket(paths, slotUid);
      }
      const configured =
        (yield* configureSerial(paths.apiSocket, IN_VM.serialLog)) &&
        (yield* configureVm(paths.apiSocket, {
          kernel: IN_VM.kernel,
          rootfs: IN_VM.rootfs,
          dataDisk: IN_VM.dataDisk,
          layer: IN_VM.layer,
          agent: IN_VM.agent,
          setup: { path: IN_VM.setup, writable: true },
          claude: undefined,
          bootArgs: SETUP_BUILD_BOOT_ARGS,
          vcpuCount: settings.vcpuCount,
          memoryMib: settings.memoryMib,
          guestCid,
          vsockPath: IN_VM.vsock,
        }));
      if (!configured) return yield* notBooted;
      yield* restrictRun(paths, slotUid);
      if (!(yield* startGuest(paths.apiSocket))) return yield* notBooted;
      const version = yield* untilExit(
        GuestAgent.ping(agent).pipe(
          Effect.timeout(AGENT_PING_TIMEOUT),
          Effect.option,
          Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced("50 millis") }),
          Effect.map(Option.getOrUndefined),
        ),
        undefined,
      );
      if (version !== GuestAgent.GUEST_AGENT_PROTOCOL) return yield* notBooted;

      yield* Effect.logInfo("Running a project's VM setup", { vmId: input.vmId });
      const running = yield* Effect.forEach(
        input.scripts,
        ({ name, script }) =>
          runAsRoot(agent, ["/usr/local/sbin/t3-setup", "run", name], script).pipe(
            Effect.filterOrFail(
              ({ code }) => code === 0,
              ({ code, output }) =>
                failed({ setupProblem: "script-failed", output, exitCode: code }),
            ),
          ),
        { discard: true },
      ).pipe(Effect.timeoutOption(SETUP_TIMEOUT));
      if (Option.isNone(running)) {
        return yield* failed({
          setupProblem: "timed-out",
          reason: `it was still running after ${Duration.format(SETUP_TIMEOUT)}`,
        });
      }
      const capturing = yield* runAsRoot(agent, ["/usr/local/sbin/t3-setup", "capture"], "").pipe(
        Effect.timeoutOption(CAPTURE_TIMEOUT),
      );
      if (Option.isNone(capturing)) {
        return yield* failed({
          reason: `saving what it changed took longer than ${Duration.format(CAPTURE_TIMEOUT)}`,
        });
      }
      const captured = capturing.value;
      // Untrusted: a wrong length only spoils the image the project's own guests mount.
      const length = Number(captured.stdout.trim());
      if (captured.code !== 0 || !Number.isSafeInteger(length) || length <= 0) {
        return yield* failed({
          reason: "saving what it changed failed",
          output: captured.output,
          exitCode: captured.code,
        });
      }
      // Firecracker writes nothing more once it is gone.
      const stopped =
        (yield* requestReboot(paths.apiSocket, agent)) &&
        Option.isSome(yield* Deferred.await(unitExited).pipe(Effect.timeoutOption(GRACEFUL_STOP)));
      if (!stopped) yield* endUnit(paths.unit, unitExited);
      exited = undefined;
      // The image goes to the store without the build VM's entry.
      yield* revokeSlotUid({ paths, slotUid });
      const rounded = Math.ceil(length / 4096) * 4096;
      if (rounded < settings.diskGib * 1024 ** 3) yield* fs.truncate(output, rounded);
      yield* fs.rename(output, input.output);
    });

    yield* build.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (exited !== undefined) yield* endUnit(paths.unit, exited);
          yield* Scope.close(scope, Exit.void);
          usedCids.delete(guestCid);
          if (!owned) return;
          yield* revokeSlotUid({ paths, slotUid });
          yield* fs.remove(paths.runtime, { recursive: true, force: true });
          const record = yield* readRecord(paths.record);
          if (Option.isSome(record)) {
            yield* removeRecord({ file: paths.record, record: record.value, runtimeRoot });
          }
          yield* removeThreadDirectory(paths);
          yield* freeBuildSlot(buildId, paths);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean up after a project's VM setup", { cause }),
          ),
        ),
      ),
      Effect.mapError((cause) =>
        isProjectLayerError(cause) ? cause : new ProjectLayerError({ step: "setup", cause }),
      ),
    );
  });

  /**
   * An isolated thread's slot, taking the first free one on its first start, and its uid, from the
   * top of the user's subordinate ids (`probe`), which the launcher maps the same way.
   */
  const placeInSlot = Effect.fnUntraced(function* (
    vmId: VmId,
    home: VmHome,
    setfacl: string | undefined,
    probe: LauncherProbe | undefined,
  ) {
    const fail = (detail: string) => new VmBootError({ vmId, stage: "start", detail });
    const slots = home.slots;
    if (slots === undefined || userId === undefined || setfacl === undefined) {
      return yield* fail(`This server can't run ${home.level} VMs.`);
    }
    const slotError = (cause: { readonly message: string }) =>
      new VmBootError({ vmId, stage: "start", cause, detail: cause.message });
    const vmUid = Effect.fnUntraced(function* () {
      const subuid = probe?.subuid ?? undefined;
      const subgid = probe?.subgid ?? undefined;
      if (subuid === undefined || subgid === undefined) {
        return yield* fail("This server has no subordinate ids for isolated VMs.");
      }
      const capacity = isolatedSlotCapacity(subuid, subgid);
      yield* fs
        .makeDirectory(home.threads, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(slotError));
      const slot = yield* slots.slotFor(hostId(vmId)).pipe(Effect.mapError(slotError));
      // Kept from a larger range: its uid would leave the range's top half.
      if (slot >= capacity) {
        return yield* fail(
          `This thread's VM holds slot ${slot}, and the server's user's subordinate ids now allow ${capacity}.`,
        );
      }
      return { slot, uid: isolatedVmIds(subuid, subgid, slot).uid };
    });
    const { slot, uid } = yield* vmUid();
    const paths = pathsFor(vmId, home, slot);
    const files = vmFilesIn(paths.directory);
    const slotUid: SlotUid = {
      slot,
      ids: { owner: userId, vmUid: uid },
      access: yield* slotHost
        .access(setfacl, { unit: paths.unit, slot, files })
        .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      files,
    };
    return { paths, slotUid };
  });

  const boot = Effect.fn("VmRuntime.boot")(function* (
    entry: ThreadEntry,
    home: VmHome,
    files: VmHostFiles,
    tools: VmHostTools,
    settings: VmSettings,
    rootless: VmLaunch,
    needs: VmEnsureOptions["needs"],
    start: VmStart,
  ) {
    const vmId = entry.vmId;
    const { paths, slotUid } =
      home.slots !== undefined
        ? yield* placeInSlot(vmId, home, tools.setfacl, rootless.probe)
        : { paths: pathsFor(vmId, home), slotUid: undefined };
    const fail = (stage: VmBootError["stage"]) => (cause: unknown) =>
      new VmBootError({ vmId, stage, cause });
    const owner = ownerStartTime;
    if (owner === undefined) return yield* new VmBootError({ vmId, stage: "start" });

    const settle = (at: ThreadPaths) =>
      settlePrevious(vmId, at).pipe(
        Effect.mapError((error) => (error._tag === "VmInUseError" ? error : fail("start")(error))),
      );
    yield* settle(paths);
    // Isolated, the slot's directory exists only once it was placed, so a move into it comes after.
    yield* ensureDirectory(paths, slotUid).pipe(Effect.mapError(fail("disk")));
    const contained = pathsFor(vmId, userHome);
    if (home.level === "isolated" && (yield* exists(contained.directory))) {
      yield* settle(contained);
      yield* moveIntoSlot(vmId, contained, paths).pipe(
        Effect.andThen(fs.remove(contained.directory, { recursive: true, force: true })),
        Effect.mapError(fail("disk")),
      );
    }
    const createdDisk = !(yield* fs.exists(paths.dataDisk).pipe(Effect.mapError(fail("disk"))));
    const isLoginVm = loginVmInstance(vmId) !== undefined;
    const hasSetup = yield* exists(paths.setup);
    const linkSetup = Effect.fnUntraced(function* (repository: VmThreadRepository, image: string) {
      yield* home.layers.linkSetup({
        repository,
        target: paths.setup,
        existingDisk: !createdDisk,
        tools,
        setup: {
          image,
          run: (build) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                entry.waitingFor = "setup";
              }).pipe(Effect.andThen(publish(vmId))),
              () =>
                runSetup({
                  vmId,
                  home,
                  files,
                  tools,
                  settings,
                  launch: rootless,
                  ...build,
                }).pipe(provideHost),
              () =>
                Effect.sync(() => {
                  entry.waitingFor = undefined;
                }).pipe(Effect.andThen(publish(vmId))),
            ),
        },
      });
    });
    const repository = repositoryFor(vmId).pipe(
      Effect.filterOrFail(
        (found) => found !== undefined,
        () => new VmHostStepError({ step: "repository" }),
      ),
    );
    /** The image an existing disk's setup must be made over before the disk's next cold boot. */
    let remakeOver: string | undefined;
    // An overlay is only valid over the lower layer it was made over. So a disk never exists without
    // its links to the layer and to the setup under its home, and they stay as long as it does.
    // `setup` is under the root, whose overlay keeps nothing: it changes with the image it is over.
    if (createdDisk || hasSetup) {
      yield* Effect.gen(function* () {
        const image = yield* imageIdentity(files.rootfs);
        if (createdDisk && isLoginVm) {
          yield* createEmptyLayer(paths, tools);
          yield* createDisk(paths, tools, settings.diskGib);
        } else if (createdDisk) {
          const from = yield* repository;
          yield* home.layers.link({ repository: from, target: paths.layer, tools });
          yield* linkSetup(from, image);
          // Left by a disk creation that never finished: no disk uses it.
          yield* fs.remove(paths.setupHome, { force: true });
          if (yield* exists(paths.setup)) yield* fs.link(paths.setup, paths.setupHome);
          yield* createDisk(paths, tools, settings.diskGib);
        } else if (!(yield* home.layers.setupMadeOver({ target: paths.setup, image }))) {
          remakeOver = image;
        }
      }).pipe(
        Effect.mapError(
          (cause) =>
            new VmBootError({
              vmId,
              stage: "disk",
              cause,
              // The setup's own output, or the reason, says what went wrong; serial.log would not.
              ...(isProjectLayerError(cause) &&
              (cause.step === "setup" || cause.reason !== undefined)
                ? { detail: cause.message }
                : {}),
            }),
        ),
      );
    }
    // Only a disk made for a project with a setup has one.
    const linkedSetup = exists(paths.setup).pipe(
      Effect.map((linked) => (linked ? paths.setup : undefined)),
    );
    let setup = remakeOver === undefined ? yield* linkedSetup : undefined;
    // A disk from before setups' homes were shared has none, and a copy of its own.
    const setupHome = (yield* exists(paths.setupHome)) ? paths.setupHome : undefined;
    const bootArgs = () =>
      [
        setup === undefined ? BOOT_ARGS : SETUP_LAYER_BOOT_ARGS,
        ...(setupHome === undefined ? [] : [SETUP_HOME_BOOT_ARG]),
        ...(isLoginVm ? [LOGIN_VM_BOOT_ARGS] : []),
      ].join(" ");
    // All threads of a provider share its login VM, so only the computer's memory limits it.
    const memoryMib = isLoginVm
      ? Math.min(Math.floor(totalMemoryBytes() / 1024 ** 2), LOGIN_VM_MAX_MEMORY_MIB)
      : settings.memoryMib;
    const startFailure = (cause: { readonly message: string }) =>
      new VmBootError({ vmId, stage: "start", cause, detail: cause.message });
    const agentDrive = yield* agentDrives
      .ensure(tools.mksquashfs)
      .pipe(Effect.mapError(startFailure));
    const claudeDrive = yield* claudeFor(vmId).pipe(Effect.mapError(startFailure));
    // The guest finds the user's config by its place after Claude's drive.
    const userConfigDrive =
      claudeDrive === undefined || isLoginVm ? undefined : yield* userConfigFor(vmId);
    const { kernel, rootfs, firecracker } = files;
    const sources = {
      kernel,
      rootfs,
      agent: agentDrive,
      claude: claudeDrive,
      userConfig: userConfigDrive,
    };
    const { claude, userConfig } = sources;
    const links = {
      ...paths.bootLinks,
      claude: claude === undefined ? undefined : paths.bootLinks.claude,
      userConfig: userConfig === undefined ? undefined : paths.bootLinks.userConfig,
    };
    const inputsOver = (bootFiles: typeof sources) =>
      hibernationInputs({
        firecracker,
        ...bootFiles,
        layer: paths.layer,
        setup,
        setupHome,
        dataDisk: IN_VM.dataDisk,
        vsockPath: IN_VM.vsock,
        bootArgs: bootArgs(),
        vcpuCount: settings.vcpuCount,
        memoryMib,
      });
    // What a cold boot would run over now, without a setup that is yet to be made again.
    const current = yield* inputsOver(sources);

    const linkBootFiles = Effect.forEach(
      BOOT_LINKS,
      (name) => {
        const source = sources[name];
        const link = paths.bootLinks[name];
        return fs
          .remove(link, { force: true })
          .pipe(Effect.andThen(source === undefined ? Effect.void : fs.link(source, link)));
      },
      { discard: true },
    );

    const unitFailure = Effect.fnUntraced(function* (
      stage: VmBootError["stage"],
      exited: Deferred.Deferred<UnitState | undefined>,
    ) {
      if (!(yield* Deferred.isDone(exited))) return new VmBootError({ vmId, stage });
      const state = yield* Deferred.await(exited);
      const journal = `journalctl --user -u ${paths.unit}`;
      const launcherFailed =
        state?.result === "exit-code" ? launcherExitReason(state.execMainStatus) : undefined;
      if (launcherFailed !== undefined) {
        return new VmBootError({
          vmId,
          stage,
          detail: `${LAUNCHER} didn't start the VM of thread ${vmId} (exit code ${state?.execMainStatus}): ${launcherFailed} \`${journal}\` has details.`,
        });
      }
      const how = state === undefined ? "" : ` (${state.result}, status ${state.execMainStatus})`;
      return new VmBootError({
        vmId,
        stage,
        detail: `The VM of thread ${vmId} stopped while it started${how}. Its firecracker.log and serial.log, and \`${journal}\`, have details.`,
      });
    });

    // A cold boot, or a restore of the thread's hibernation over the files it booted with.
    const launch = Effect.fnUntraced(function* (restore: string | undefined) {
      const guestCid = allocateCid();
      const scope = yield* Scope.fork(vmsScope);
      const proxyConnections = { open: 0 };
      let exited: Deferred.Deferred<UnitState | undefined> | undefined;

      // Waits for the unit to go, so a cold boot after a failed restore never shares the disk with it.
      const cleanup = Effect.gen(function* () {
        if (exited !== undefined) yield* endUnit(paths.unit, exited);
        yield* Scope.close(scope, Exit.void);
        yield* revokeSlotUid({ paths, slotUid });
        yield* fs.remove(paths.runtime, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* fs.remove(paths.record, { force: true }).pipe(Effect.ignore);
        usedCids.delete(guestCid);
      });

      return yield* Effect.gen(function* () {
        // Taken before Firecracker opens the files, so a snapshot records what its VM runs over.
        const inputs = yield* Effect.gen(function* () {
          if (restore !== undefined) return restore;
          return yield* encodeHibernationInputs(yield* inputsOver(links));
        }).pipe(Effect.mapError(fail("start")));
        const unitExited = yield* Effect.gen(function* () {
          yield* prepareRunDirectory(paths);
          return yield* startUnit(paths, firecracker, owner, slotUid, rootless);
        }).pipe(Effect.mapError(fail("start")));
        exited = unitExited;
        const vm: RunningVm = {
          vmId,
          paths,
          slotUid,
          scope,
          exited: unitExited,
          guestCid,
          agent: { path: paths.vsock, vsockPort: GuestAgent.GUEST_AGENT_PORT },
          proxyConnections,
          inputs,
          memoryBytes: memoryMib * 1024 ** 2,
          leases: 0,
          sessions: new Set(),
          idleTimer: undefined,
          snapshotType: "Diff",
          memoryBase: restore !== undefined,
          paused: undefined,
          stopping: false,
        };
        // Watches from outside the VM's scope: closing it must not interrupt its own cleanup. The
        // parent of all VM scopes closes after the stop on layer close, which awaits this watch.
        yield* Deferred.await(unitExited).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              vm.stopping || entry.vm !== vm
                ? Effect.void
                : withLock(
                    entry,
                    Effect.suspend(() => {
                      if (vm.stopping || entry.vm !== vm) return Effect.void;
                      entry.failure = { stage: "exited", message: "The VM stopped by itself." };
                      return stopVm(entry, vm);
                    }),
                  ),
            ),
          ),
          Effect.forkIn(vmsScope),
        );

        const untilExit = <A>(effect: Effect.Effect<A>, gone: A, timeout = BOOT_TIMEOUT) =>
          effect.pipe(
            Effect.raceFirst(Deferred.await(unitExited).pipe(Effect.as(gone))),
            Effect.timeoutOption(timeout),
            Effect.map(Option.getOrElse(() => gone)),
          );
        const apiUp = yield* untilExit(
          apiAnswers(paths.apiSocket).pipe(
            Effect.repeat({ until: (up) => up, schedule: Schedule.spaced("5 millis") }),
          ),
          false,
        );
        if (!apiUp) return yield* yield* unitFailure("start", unitExited);

        // Listening before the guest runs: a restored guest may connect at once.
        if (proxyHandler !== undefined) {
          // The socket's path names the thread, never its peer's credentials (SO_PEERCRED),
          // which a Flatpak sandbox reads as uid 65534.
          const server = yield* NodeSocketServer.make({ path: paths.proxySocket }).pipe(
            Scope.provide(scope),
            Effect.mapError(fail("start")),
          );
          yield* openProxySocket(paths, slotUid).pipe(Effect.mapError(fail("start")));
          yield* server
            .run((socket) => {
              let holding = false;
              const holdsVm = (holds: boolean) => {
                if (holds !== holding) proxyConnections.open += holds ? 1 : -1;
                holding = holds;
              };
              return Effect.acquireUseRelease(
                Effect.sync(() => holdsVm(true)),
                () => proxyHandler({ vmId, socket, holdsVm }),
                () => Effect.sync(() => holdsVm(false)),
              );
            })
            .pipe(Effect.ignore, Effect.forkIn(scope));
        }
        if (!(yield* configureSerial(paths.apiSocket, IN_VM.serialLog))) {
          return yield* yield* unitFailure("start", unitExited);
        }

        const beforeGuestRuns = restrictRun(paths, slotUid).pipe(Effect.mapError(fail("start")));
        if (restore === undefined) {
          const booted = yield* configureVm(paths.apiSocket, {
            kernel: IN_VM.kernel,
            rootfs: IN_VM.rootfs,
            dataDisk: IN_VM.dataDisk,
            layer: IN_VM.layer,
            agent: IN_VM.agent,
            setup: setup === undefined ? undefined : { path: IN_VM.setup, writable: false },
            setupHome: setupHome === undefined ? undefined : IN_VM.setupHome,
            claude: claude === undefined ? undefined : IN_VM.claude,
            userConfig: userConfig === undefined ? undefined : IN_VM.userConfig,
            bootArgs: bootArgs(),
            vcpuCount: settings.vcpuCount,
            memoryMib,
            returnsMemory: isLoginVm,
            guestCid,
            vsockPath: IN_VM.vsock,
          });
          if (!booted) return yield* yield* unitFailure("start", unitExited);
          yield* beforeGuestRuns;
          if (!(yield* startGuest(paths.apiSocket))) {
            return yield* yield* unitFailure("start", unitExited);
          }
        } else {
          if (!(yield* loadSnapshot(paths.apiSocket, IN_VM.snapshot))) {
            return yield* yield* unitFailure("start", unitExited);
          }
          // The load reopened the files: they must still be those checked before the launch.
          const reopened = yield* inputsOver(links).pipe(
            Effect.flatMap((now) => changedHibernationInputs(inputs, now)),
          );
          if (reopened.length > 0) {
            return yield* new VmBootError({
              vmId,
              stage: "start",
              detail: `Inputs changed during the restore: ${reopened.join(", ")}.`,
            });
          }
          yield* beforeGuestRuns;
          // Used once: gone before the guest runs, so the snapshot never outlives the disk it
          // matches. `memory` without it is only the next diff's base, never restorable.
          yield* fs.remove(paths.snapshot.state).pipe(Effect.mapError(fail("start")));
          if (!(yield* setVmPaused(paths.apiSocket, false))) {
            return yield* yield* unitFailure("start", unitExited);
          }
        }

        const version = yield* untilExit(
          GuestAgent.ping(vm.agent).pipe(
            Effect.timeout(AGENT_PING_TIMEOUT),
            Effect.option,
            Effect.repeat({
              until: Option.isSome,
              schedule: Schedule.spaced("50 millis"),
            }),
            Effect.map(Option.getOrUndefined),
          ),
          undefined,
          restore === undefined ? BOOT_TIMEOUT : RESTORE_CONNECT_TIMEOUT,
        );
        if (version === undefined) return yield* yield* unitFailure("connect", unitExited);
        if (version !== GuestAgent.GUEST_AGENT_PROTOCOL) {
          return yield* new VmBootError({
            vmId,
            stage: "connect",
            detail: `The VM image's guest agent speaks protocol ${version}, and this server needs ${GuestAgent.GUEST_AGENT_PROTOCOL}. Rebuild the image with \`vp run vm:image\`.`,
          });
        }
        // Up, so its caller may no longer end the start before the thread's entry has the VM.
        start.launching = true;
        return vm;
      }).pipe(Effect.onError(() => cleanup));
    });

    const markUnstopped = (cause: "" | "update") =>
      fs
        .writeFileString(paths.unstopped, cause)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not mark a started VM", { vmId, cause }),
          ),
        );

    // Restorable only while a cold boot would run over the same files, and the thread's links are
    // still those files.
    const recorded =
      !createdDisk &&
      (yield* fs.exists(paths.snapshot.state).pipe(Effect.orElseSucceed(() => false)))
        ? yield* fs.readFileString(paths.inputs).pipe(Effect.orElseSucceed(() => ""))
        : undefined;
    // Written with each snapshot. The guest fetches the proxy's CA only at boot.
    const beforeCa =
      recorded !== undefined &&
      (yield* fs.stat(paths.inputs).pipe(
        Effect.map((info) => Option.exists(info.mtime, (at) => at.getTime() < proxyCaMadeAt)),
        Effect.orElseSucceed(() => false),
      ));
    const changed =
      recorded === undefined
        ? undefined
        : Array.from(
            new Set([
              ...(yield* changedHibernationInputs(recorded, current)),
              ...(yield* changedHibernationInputs(recorded, yield* inputsOver(links))),
              ...(beforeCa ? ["proxyCa"] : []),
            ]),
          );
    if (changed !== undefined && changed.length > 0 && needs !== "memory") {
      yield* Effect.logInfo("Booting a hibernated VM instead of restoring it: its inputs changed", {
        vmId,
        changed,
      });
    }
    if (recorded !== undefined && changed?.length === 0) {
      start.launching = true;
      const restored = yield* launch(recorded).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(
            `Could not restore a hibernated VM${needs === "memory" ? "" : "; booting it instead"}`,
            { vmId, cause },
          ),
        ),
        Effect.option,
      );
      if (Option.isSome(restored)) {
        yield* Effect.logInfo("Restored a hibernated VM", { vmId });
        yield* markUnstopped("");
        return { vm: restored.value, createdDisk, restored: true };
      }
      // The guest may have run on past its memory before it failed, so nothing may resume from it.
      yield* discardStopped(paths).pipe(Effect.ignore);
      yield* losePersistent(entry);
      start.launching = false;
    }
    if (needs === "memory") return yield* new VmNotRunningError({ vmId });
    if (start.callerLeft) return yield* Effect.interrupt;
    // Before making a setup, which can take long enough for Claude's drive to be replaced.
    yield* linkBootFiles.pipe(Effect.mapError(fail("start")));
    let remake: VmSetupRemake | undefined;
    // Only here: a restored VM keeps its processes, and goes on without what it booted without.
    if (remakeOver !== undefined) {
      const image = remakeOver;
      yield* Effect.logInfo("Making the thread's VM setup over the updated image", { vmId });
      const remade = yield* repository.pipe(
        Effect.flatMap((from) => linkSetup(from, image)),
        Effect.andThen(linkedSetup),
        Effect.map((made) => ({ setup: made, missing: undefined })),
        // The disk has the thread's work, so it boots whatever became of its branch, remote or
        // setup. The old link stays, for the next cold boot to try again.
        Effect.catch((cause) =>
          Effect.logWarning(
            "Could not make the thread's VM setup over the updated image; starting without it",
            { vmId, cause },
          ).pipe(Effect.as({ setup: undefined, missing: setupMissing(cause) })),
        ),
      );
      setup = remade.setup;
      remake = { vmId, ...(remade.missing === undefined ? {} : { missing: remade.missing }) };
    }
    // What an earlier boot that failed or was left already found, or undefined with nothing lost.
    let lost = createdDisk
      ? undefined
      : yield* fs.readFileString(paths.unstopped).pipe(Effect.orElseSucceed(() => undefined));
    if (lost !== undefined && changedByUpdate(changed ?? [])) {
      lost = "update";
      yield* markUnstopped("update");
    }
    // Together, as the caller may leave during this boot: without the snapshot they are gone.
    yield* discardHibernation(paths).pipe(
      Effect.mapError(fail("start")),
      Effect.andThen(losePersistent(entry)),
      Effect.uninterruptible,
    );
    const vm = yield* launch(undefined);
    yield* markUnstopped("");
    if (lost !== undefined) {
      yield* PubSub.publish(freshStarts, {
        vmId,
        cause: lost === "update" ? ("update" as const) : ("other" as const),
      });
    }
    if (remake !== undefined) yield* PubSub.publish(setupRemakes, remake);
    return { vm, createdDisk, restored: false };
  });

  const agentOpen = Effect.fnUntraced(function* (
    vm: RunningVm,
    input: VmCommand,
    operation: VmCommandError["operation"],
    pty?: { readonly cols: number; readonly rows: number },
  ) {
    const commandError = (cause: unknown) =>
      new VmCommandError({ vmId: vm.vmId, operation, cause });
    const env = { ...GUEST_BASE_ENV, ...input.env };
    if (input.command.length === 0) {
      return yield* commandError(new Error("A guest command needs a program."));
    }
    if (!Object.keys(env).every((name) => ENV_NAME.test(name))) {
      return yield* commandError(new Error("Guest environment names must be shell names."));
    }
    return yield* GuestAgent.open(vm.agent, {
      command: input.command,
      env,
      cwd: input.cwd ?? VM_GUEST_WORKSPACE,
      ...(pty === undefined ? {} : { pty }),
    }).pipe(Effect.mapError(commandError));
  });

  // The guest command runs as the leader of its own session, which signals reach whole.
  const spawnGuest = Effect.fn("VmRuntime.spawnGuest")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    input: VmCommand,
    operation: VmCommandError["operation"],
  ) {
    const commandError = (cause: unknown) =>
      new VmCommandError({ vmId: vm.vmId, operation, cause });
    yield* Effect.acquireRelease(acquireLease(vm), () => releaseLease(entry, vm));
    yield* awaitRunning(entry, vm);
    const child = yield* agentOpen(vm, input, operation);
    yield* Effect.acquireRelease(
      Effect.sync(() => vm.sessions.add(child)),
      () => Effect.sync(() => vm.sessions.delete(child)),
    );
    const exited = yield* Deferred.make<GuestAgent.GuestExit>();
    yield* child.exit.pipe(
      Effect.flatMap((exit) => Deferred.succeed(exited, exit)),
      Effect.forkScoped,
    );
    const kill = (signal: VmSignal = "SIGTERM") =>
      child.signal(signal).pipe(Effect.mapError(commandError));
    // Closing the connection also ends the session, after the agent's own grace.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (yield* Deferred.isDone(exited)) return;
        // The agent takes no signal while the process leaves its input unread.
        const ended = yield* kill("SIGTERM").pipe(
          Effect.ignore,
          Effect.andThen(Deferred.await(exited)),
          Effect.timeoutOption(TERMINATE_GRACE),
        );
        if (Option.isNone(ended)) {
          yield* kill("SIGKILL").pipe(Effect.ignore, Effect.timeoutOption(KILL_GRACE));
        }
      }),
    );

    return {
      stdin: Sink.forEach((chunk: Uint8Array) => child.write(chunk)).pipe(
        Sink.mapEffect(() => child.endInput),
        Sink.mapError(commandError),
      ),
      stdout: child.stdout.pipe(Stream.mapError(commandError)),
      stderr: child.stderr.pipe(Stream.mapError(commandError)),
      exitCode: Deferred.await(exited).pipe(Effect.map((exit) => exit.code)),
      exit: Deferred.await(exited),
      kill,
    } satisfies VmProcess;
  });

  // After a restore, under the thread's lock: one the agent no longer has ends as lost.
  const reattachPersistent = (entry: ThreadEntry, vm: RunningVm) =>
    Effect.forEach(
      Array.from(entry.persistent),
      (process) =>
        process.child.reattach(vm.agent).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not reattach a process after a restore", {
              vmId: entry.vmId,
              cause,
            }).pipe(Effect.andThen(process.child.lose)),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );

  // A running VM with a lease taken: starting or restoring it, and retrying when it hibernates
  // or stops between the start and the lease.
  const holdVm = Effect.fnUntraced(function* (entry: ThreadEntry) {
    for (let attempt = 0; attempt < 3; attempt++) {
      yield* ensure(entry.vmId);
      const vm = entry.vm;
      if (vm === undefined) continue;
      yield* acquireLease(vm);
      if (yield* Effect.isSuccess(awaitRunning(entry, vm))) return vm;
      yield* releaseLease(entry, vm);
    }
    return yield* new VmNotRunningError({ vmId: entry.vmId });
  });

  // Running and attached, starting or restoring the VM; `hold` also keeps it running until idle.
  const attachPersistent = Effect.fn("VmRuntime.attachPersistent")(
    function* (entry: ThreadEntry, persistent: PersistentProcess, hold: boolean) {
      if (yield* persistent.child.ended) return;
      const current = entry.vm;
      const running = current !== undefined && !current.stopping;
      if (hold) {
        const held = persistent.holder.vm;
        if (held === undefined || held !== current || !running) {
          persistent.holder.vm = yield* holdVm(entry);
        }
      } else if (!running || !(yield* persistent.child.attached)) {
        yield* ensure(entry.vmId);
      }
      const vm = entry.vm;
      if (vm !== undefined && !(yield* persistent.child.attached)) {
        yield* persistent.child.reattach(vm.agent).pipe(Effect.ignore);
      }
    },
    (effect, _entry, persistent) => persistent.lock.withPermit(effect),
  );

  // Its owner is idle: the VM hibernates now unless something else holds it.
  const idlePersistent = Effect.fn("VmRuntime.idlePersistent")(
    function* (entry: ThreadEntry, persistent: PersistentProcess) {
      const vm = persistent.holder.vm;
      persistent.holder.vm = undefined;
      if (vm === undefined || vm !== entry.vm) return;
      vm.leases -= 1;
      yield* scheduleIdleStop(entry, vm, Duration.zero);
    },
    (effect, _entry, persistent) => persistent.lock.withPermit(effect),
  );

  const spawnPersistent = Effect.fn("VmRuntime.spawnPersistent")(function* (
    entry: ThreadEntry,
    input: VmCommand,
  ) {
    const commandError = (cause: unknown) =>
      new VmCommandError({ vmId: entry.vmId, operation: "spawn", cause });
    const holder: PersistentProcess["holder"] = { vm: undefined };
    const vm = yield* Effect.acquireRelease(
      holdVm(entry).pipe(Effect.tap((vm) => Effect.sync(() => (holder.vm = vm)))),
      // Whichever VM it holds then, unless that VM is gone.
      () =>
        Effect.suspend(() => {
          const held = holder.vm;
          holder.vm = undefined;
          return held !== undefined && held === entry.vm ? releaseLease(entry, held) : Effect.void;
        }),
    );
    const env = { ...GUEST_BASE_ENV, ...input.env };
    if (input.command.length === 0) {
      return yield* commandError(new Error("A guest command needs a program."));
    }
    if (!Object.keys(env).every((name) => ENV_NAME.test(name))) {
      return yield* commandError(new Error("Guest environment names must be shell names."));
    }
    const child = yield* GuestAgent.openDetachable(vm.agent, {
      command: input.command,
      env,
      cwd: input.cwd ?? VM_GUEST_WORKSPACE,
    }).pipe(Effect.mapError(commandError));
    const persistent: PersistentProcess = { child, lock: Semaphore.makeUnsafe(1), holder };
    yield* Effect.acquireRelease(
      Effect.sync(() => entry.persistent.add(persistent)),
      () => Effect.sync(() => entry.persistent.delete(persistent)),
    );
    const attach = (hold: boolean) =>
      attachPersistent(entry, persistent, hold).pipe(
        Effect.tapError(() => child.lose),
        Effect.mapError(commandError),
        provideHost,
      );
    return {
      // A write restores the VM without holding it: its idle timeout applies again.
      stdin: Sink.forEach((chunk: Uint8Array) =>
        attach(false).pipe(Effect.andThen(child.write(chunk))),
      ).pipe(Sink.mapEffect(() => child.endInput)),
      stdout: child.stdout.pipe(Stream.mapError(commandError)),
      stderr: child.stderr.pipe(Stream.mapError(commandError)),
      exitCode: child.exit.pipe(Effect.map((exit) => exit.code)),
      exit: child.exit,
      pid: child.session,
      // A hibernated one is not woken to be killed: its agent ends it after the next restore.
      kill: Effect.fn("VmRuntime.killPersistent")(function* (signal: VmSignal = "SIGTERM") {
        if (yield* child.attached) {
          return yield* child.signal(signal).pipe(Effect.mapError(commandError));
        }
        yield* child.lose;
      }),
      wake: attach(true).pipe(
        Effect.andThen(child.ended),
        Effect.map((ended) => !ended),
      ),
      stillRuns: Effect.gen(function* () {
        if (yield* child.ended) return false;
        const pid = yield* child.session;
        const { vm } = entry;
        if (pid === undefined || vm === undefined) return true;
        const { exitCode } = yield* runGuest(
          entry,
          vm,
          { command: ["/bin/bash", "-c", STILL_RUNS, "bash", String(pid)], cwd: "/" },
          Stream.empty,
          "exec",
        );
        if (exitCode !== ENDED) return true;
        // Ends what it left in its session, as closing it would.
        yield* child.signal("SIGKILL").pipe(Effect.ignore);
        yield* child.lose;
        return false;
      }).pipe(
        Effect.orElseSucceed(() => true),
        Effect.timeoutOption("10 seconds"),
        Effect.map(Option.getOrElse(() => true)),
        provideHost,
      ),
      idle: idlePersistent(entry, persistent).pipe(provideHost),
    } satisfies VmPersistentProcess;
  });

  // Host-side helper commands (the guest `sync`, what still runs); they hold no idle lease of their own.
  const runHelperCommand = Effect.fn("VmRuntime.runHelperCommand")(function* (
    vm: RunningVm,
    command: ReadonlyArray<string>,
    operation: VmCommandError["operation"],
  ) {
    const child = yield* agentOpen(vm, { command }, operation);
    return yield* child.exit;
  }, Effect.scoped);

  const peek = Effect.fnUntraced(
    function* (vmId: VmId, input: VmCommand) {
      const vm = threads.get(vmId)?.vm;
      if (vm === undefined || vm.stopping || vm.paused !== undefined) return undefined;
      const child = yield* agentOpen(vm, input, "exec");
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      yield* child.stdout.pipe(
        Stream.takeWhile((chunk) => (size += chunk.length) <= MAX_PEEK_OUTPUT),
        Stream.runForEach((chunk) => Effect.sync(() => chunks.push(chunk))),
      );
      if (size > MAX_PEEK_OUTPUT || (yield* child.exit).code !== 0) return undefined;
      return Buffer.concat(chunks).toString("utf8");
    },
    Effect.scoped,
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

  const collect = (stream: Stream.Stream<Uint8Array, VmCommandError>) =>
    stream.pipe(
      Stream.runFold(
        () => ({ chunks: [] as Uint8Array[], size: 0 }),
        (state, chunk) => {
          if (state.size < MAX_EXEC_OUTPUT) {
            const kept = chunk.subarray(0, MAX_EXEC_OUTPUT - state.size);
            state.chunks.push(kept);
            state.size += kept.length;
          }
          return state;
        },
      ),
      Effect.map((state) => {
        const textDecoder = new TextDecoder();
        return (
          state.chunks.map((chunk) => textDecoder.decode(chunk, { stream: true })).join("") +
          textDecoder.decode()
        );
      }),
    );

  const runGuest = Effect.fn("VmRuntime.runGuest")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    input: VmCommand,
    stdin: Stream.Stream<Uint8Array, VmCommandError>,
    operation: VmCommandError["operation"],
  ) {
    const child = yield* spawnGuest(entry, vm, input, operation);
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collect(child.stdout),
        collect(child.stderr),
        Stream.run(stdin, child.stdin).pipe(Effect.andThen(child.exitCode)),
      ],
      { concurrency: "unbounded" },
    );
    return { exitCode, stdout, stderr };
  }, Effect.scoped);

  const makeHandle = (entry: ThreadEntry, vm: RunningVm, createdDisk: boolean): VmHandle => ({
    vmId: vm.vmId,
    createdDisk,
    spawn: (input) => spawnGuest(entry, vm, input, "spawn").pipe(provideHost),
    spawnPersistent: (input) => spawnPersistent(entry, input).pipe(provideHost),
    exec: Effect.fn("VmRuntime.exec")(function* (input: Parameters<VmHandle["exec"]>[0]) {
      const stdin =
        input.stdin === undefined
          ? Stream.empty
          : Stream.make(
              typeof input.stdin === "string" ? encoder.encode(input.stdin) : input.stdin,
            );
      return yield* runGuest(entry, vm, input, stdin, "exec");
    }, provideHost),
    openPty: Effect.fn("VmRuntime.openPty")(function* (input: Parameters<VmHandle["openPty"]>[0]) {
      yield* acquireLease(vm);
      const released = Effect.suspend(() => releaseLease(entry, vm));
      const scope = yield* Scope.make();
      const closed = Scope.close(scope, Exit.void).pipe(Effect.andThen(released));
      yield* awaitRunning(entry, vm).pipe(Effect.onError(() => closed));
      const opened = Effect.gen(function* () {
        const child = yield* agentOpen(
          vm,
          {
            command: input.command ?? ["/bin/bash", "-l"],
            env: { TERM: "xterm-256color", ...input.env },
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          },
          "openPty",
          { cols: input.cols, rows: input.rows },
        ).pipe(Scope.provide(scope));
        const hasChildren = (pid: number) =>
          runGuest(
            entry,
            vm,
            { command: ["/usr/bin/pgrep", "-P", String(pid)], cwd: "/" },
            Stream.empty,
            "exec",
          ).pipe(
            Effect.map((result) => result.exitCode === 0),
            Effect.orElseSucceed(() => false),
            // A guest that never answers must not stall settlement sweeps; keep the thread open.
            Effect.timeoutOption("2 seconds"),
            Effect.map(Option.getOrElse(() => true)),
            provideHost,
          );
        const canonicalInput = (pid: number) =>
          runGuest(
            entry,
            vm,
            { command: ["/usr/bin/stty", "-F", `/proc/${pid}/fd/0`, "-a"], cwd: "/" },
            Stream.empty,
            "exec",
          ).pipe(
            Effect.map((result) =>
              result.exitCode === 0 ? !result.stdout.includes("-icanon") : undefined,
            ),
            Effect.orElseSucceed(() => undefined),
            // A guest too busy to answer is asked again; `undefined` would end the wait for raw input.
            Effect.timeoutOption("2 seconds"),
            Effect.map(Option.getOrElse((): boolean | undefined => true)),
            provideHost,
          );
        return yield* makeGuestPty(child, provideHost(closed), scope, hasChildren, canonicalInput);
      });
      // The guest's agent can take the connection and never answer.
      return yield* opened.pipe(
        Effect.timeoutOrElse({
          duration: OPEN_PTY_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new VmCommandError({
                vmId: vm.vmId,
                operation: "openPty",
                cause: new Error("The guest didn't answer in time."),
              }),
            ),
        }),
        Effect.onError(() => closed),
      );
    }, provideHost),
    copyIn: Effect.fn("VmRuntime.copyIn")(function* (input: Parameters<VmHandle["copyIn"]>[0]) {
      const data =
        "data" in input
          ? Stream.make(input.data)
          : fs
              .stream(input.hostPath)
              .pipe(
                Stream.mapError(
                  (cause) => new VmCommandError({ vmId: vm.vmId, operation: "copyIn", cause }),
                ),
              );
      const result = yield* runGuest(
        entry,
        vm,
        {
          command: [
            "/bin/sh",
            "-c",
            'set -e; mkdir -p -- "$(dirname -- "$1")"; cat > "$1.t3-copy"; mv -f -- "$1.t3-copy" "$1"',
            "sh",
            input.guestPath,
          ],
        },
        data,
        "copyIn",
      );
      if (result.exitCode !== 0) {
        return yield* new VmCommandError({
          vmId: vm.vmId,
          operation: "copyIn",
          exitCode: result.exitCode,
        });
      }
    }, provideHost),
    copyInDirectory: Effect.fn("VmRuntime.copyInDirectory")(function* (
      input: Parameters<VmHandle["copyInDirectory"]>[0],
    ) {
      const failed = (exitCode?: number, cause?: unknown) =>
        new VmCommandError({ vmId: vm.vmId, operation: "copyIn", exitCode, cause });
      const unpacked = `${input.guestPath}.t3-copy`;
      const named = input.files === undefined ? ["."] : ["--no-recursion", "--null", "-T", "-"];
      yield* Effect.scoped(
        Effect.gen(function* () {
          // Host tar archives links as links, so nothing outside `hostPath` reaches the guest.
          const archive = yield* spawner
            .spawn(
              ChildProcess.make(
                "tar",
                ["--format=pax", "-C", input.hostPath, "-cf", "-", ...named],
                {
                  env: { PATH: environment.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
                  extendEnv: false,
                  stdin:
                    input.files === undefined
                      ? "ignore"
                      : Stream.make(
                          encoder.encode(input.files.map((file) => `./${file}\0`).join("")),
                        ),
                },
              ),
            )
            .pipe(Effect.mapError((cause) => failed(undefined, cause)));
          const result = yield* runGuest(
            entry,
            vm,
            {
              command: [
                "/bin/sh",
                "-c",
                'set -e; rm -rf -- "$1"; mkdir -p -- "$1"; tar -x -f - -C "$1" --no-same-owner || { rm -rf -- "$1"; exit 1; }',
                "sh",
                unpacked,
              ],
            },
            archive.stdout.pipe(Stream.mapError((cause) => failed(undefined, cause))),
            "copyIn",
          );
          const archived = yield* archive.exitCode.pipe(
            Effect.map(Number),
            Effect.mapError((cause) => failed(undefined, cause)),
          );
          if (archived !== 0) return yield* failed(archived);
          if (result.exitCode !== 0) return yield* failed(result.exitCode);
          // Its own command: an archive that was cut off between two files looks whole to the guest.
          const placed = yield* runGuest(
            entry,
            vm,
            { command: ["/bin/sh", "-c", PLACE_DIRECTORY_SCRIPT, "sh", unpacked, input.guestPath] },
            Stream.empty,
            "copyIn",
          );
          if (placed.exitCode !== 0) return yield* failed(placed.exitCode);
        }),
      );
    }, provideHost),
    pull: Effect.fn("VmRuntime.pull")(
      function* (input: Parameters<VmHandle["pull"]>[0]) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnGuest(
              entry,
              vm,
              {
                command: [
                  "/bin/sh",
                  "-c",
                  `cd -- "$1" 2>/dev/null || exit ${GUEST_PATH_MISSING}; exec tar --format=pax --ignore-failed-read --warning=no-file-changed -cf - .`,
                  "sh",
                  input.guestPath,
                ],
              },
              "pull",
            );
            yield* Stream.run(Stream.empty, child.stdin);
            const extracted = yield* Effect.exit(
              replaceDirectoryFromTar({ archive: child.stdout, hostPath: input.hostPath }),
            );
            const archiveError = Exit.isFailure(extracted)
              ? Option.getOrUndefined(Cause.findErrorOption(extracted.cause))
              : undefined;
            if (isGuestArchiveError(archiveError) && archiveError.reason !== "invalid-archive") {
              return yield* new VmPullError({ vmId: vm.vmId, reason: archiveError.reason });
            }
            const exitCode = yield* child.exitCode;
            if (exitCode === GUEST_PATH_MISSING) return Option.none();
            // tar exits 1 when a file changed while it was read, as transcripts do mid-turn.
            if (exitCode !== 0 && exitCode !== 1) {
              return yield* new VmCommandError({
                vmId: vm.vmId,
                operation: "pull",
                exitCode,
              });
            }
            if (Exit.isSuccess(extracted)) {
              // tar always ends its output with an end-of-archive block.
              if (Option.isSome(extracted.value)) return extracted.value;
              return yield* new VmPullError({ vmId: vm.vmId, reason: "invalid-archive" });
            }
            return yield* isGuestArchiveError(archiveError)
              ? new VmPullError({ vmId: vm.vmId, reason: archiveError.reason })
              : new VmCommandError({
                  vmId: vm.vmId,
                  operation: "pull",
                  cause: Cause.squash(extracted.cause),
                });
          }),
        );
      },
      Effect.timeoutOrElse({
        duration: PULL_TIMEOUT,
        orElse: () => Effect.fail(new VmPullError({ vmId: vm.vmId, reason: "timeout" })),
      }),
      entry.pulls.withPermit,
      provideHost,
    ),
  });

  /** Under the thread's lock, in a fiber of the runtime's. */
  const startVm = Effect.fnUntraced(function* (
    entry: ThreadEntry,
    needs: VmEnsureOptions["needs"],
    start: VmStart,
  ) {
    const vmId = entry.vmId;
    const settings = yield* config.settings;
    const images = yield* imageDirectory;
    const hostNow = Effect.gen(function* () {
      const host = yield* hostReport;
      if ("problem" in host) {
        return yield* new VmUnavailableError({
          reason: "flatpak-sandbox",
          detail: host.problem.detail,
        });
      }
      const status = yield* isolationStatus(settings, host.report);
      const probe = yield* probeHost({
        imageDirectory: images,
        binaryDirectory: launcherHost.binaries ?? images,
        kvmDevice: KVM_DEVICE,
        searchPath: environment.PATH,
        missingGuestAgent: guestAgentProbe,
        buildsMissingImage: imageGate.buildsMissing,
        userManagerSocket,
        isolated: status.isolation.level === "isolated",
        reported: host.report,
        osRelease,
        aptSuite: config.aptSuite,
      });
      if (!probe.availability.available || !("files" in probe)) {
        return yield* new VmUnavailableError({
          reason: probe.availability.reason ?? "unsupported-platform",
          detail: probe.availability.detail,
        });
      }
      return { status, probe };
    });
    const { status, probe } = yield* hostNow;
    entry.transition = "starting";
    entry.failure = undefined;
    yield* publish(vmId);
    // A build lands the image under the same paths, so the probe's files stay valid.
    const waitForImage = Effect.gen(function* () {
      const wait = yield* imageGate.wait;
      if (wait === undefined) return;
      entry.waitingFor = "image";
      yield* publish(vmId);
      const reportProgress = imageGate.progress.pipe(
        Stream.runForEach((percent) =>
          Effect.suspend(() => {
            entry.imageProgress = percent;
            return publish(vmId);
          }),
        ),
        Effect.andThen(Effect.never),
      );
      yield* wait.pipe(
        Effect.raceFirst(reportProgress),
        Effect.ensuring(
          Effect.sync(() => {
            entry.waitingFor = undefined;
            entry.imageProgress = undefined;
          }),
        ),
      );
    });
    const gateImage = waitForImage.pipe(
      Effect.mapError(
        (cause) => new VmBootError({ vmId, stage: "start", cause, detail: cause.message }),
      ),
    );
    // Only a missing folder fails it: a read-only images folder still boots.
    const markUsed = markImageUsed(images).pipe(
      Effect.catchIf(
        (error) => error.reason._tag !== "NotFound",
        (cause) => Effect.logWarning("Could not mark the VM image used", { cause }),
      ),
    );
    // Marked before anything links from it, so no sweep takes it from this boot; a sweep that
    // took it first leaves it to the image's download, or `vp run vm:image` on a dev server.
    const prepareImage = gateImage.pipe(
      Effect.andThen(markUsed),
      Effect.catchTags({ PlatformError: () => gateImage.pipe(Effect.andThen(markUsed)) }),
      Effect.catchTags({
        PlatformError: () =>
          Effect.fail(
            new VmUnavailableError({ reason: "rootfs-missing", detail: probe.files.rootfs }),
          ),
      }),
      Effect.tap(() => sweepImages),
    );
    const booted = yield* prepareImage.pipe(
      // The image's first download brings the launcher.
      Effect.andThen(
        status.isolation.reason === "launcher-missing"
          ? hostNow
          : Effect.succeed({ status, probe }),
      ),
      Effect.flatMap((host) =>
        chooseHome(vmId, host.status).pipe(
          Effect.flatMap((home) =>
            boot(
              entry,
              home,
              host.probe.files,
              host.probe.tools,
              settings,
              host.status.launch,
              needs,
              start,
            ),
          ),
        ),
      ),
      Effect.tap(({ vm }) =>
        Effect.sync(() => {
          entry.vm = vm;
        }),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error._tag === "VmNotRunningError") return;
          entry.failure = {
            stage:
              error._tag === "VmInUseError"
                ? "in-use"
                : error._tag === "VmUnavailableError"
                  ? "start"
                  : error.stage,
            message: error.message,
          };
        }),
      ),
      Effect.ensuring(
        Effect.suspend(() => {
          entry.transition = undefined;
          return publish(vmId);
        }),
      ),
    );
    if (booted.restored) yield* reattachPersistent(entry, booted.vm);
    yield* scheduleIdleStop(entry, booted.vm);
    return makeHandle(entry, booted.vm, booted.createdDisk);
  });

  /**
   * Under the entry's lock, which a removal's deletion takes after it is saved: so a login VM that
   * was asked for too late is refused here, and one asked for in time is deleted after it.
   */
  const readyLogin = Effect.fnUntraced(function* (entry: ThreadEntry) {
    const { vmId } = entry;
    const instanceId = loginVmInstance(vmId);
    if (instanceId === undefined) return;
    const refuse = (detail: string) => (cause?: unknown) =>
      new VmBootError({ vmId, stage: "start", detail, ...(cause === undefined ? {} : { cause }) });
    const saved = yield* hasProviderInstance(instanceId).pipe(
      Effect.mapError(
        refuse("The settings can't be read, so the VM with this provider's sign-in can't start."),
      ),
    );
    if (!saved) {
      return yield* refuse("This provider was removed. Choose another one for this thread.")();
    }
    yield* deleteDueLogin(entry, instanceId).pipe(
      Effect.mapError(
        refuse(
          "The VM of a removed provider with the same id could not be deleted, so this one can't start.",
        ),
      ),
    );
  });

  /**
   * A caller that leaves (a closed file, a cut request) must not end a VM that is resuming: its
   * snapshot is gone by then. So the runtime owns the start and the lock it holds, and the VM goes
   * idle as usual if nobody wants it. A cold boot has no memory to lose yet, and what comes before
   * it can be a long setup build: both still end with their caller.
   */
  const ensure = Effect.fn("VmRuntime.ensure")(function* (vmId: VmId, options?: VmEnsureOptions) {
    yield* Effect.annotateCurrentSpan({ vmId });
    const entry = entryFor(vmId);
    const release = Semaphore.release(entry.lock, 1);
    const running = Effect.gen(function* () {
      yield* readyLogin(entry);
      if (entry.vm !== undefined && !entry.vm.stopping) {
        return makeHandle(entry, entry.vm, false);
      }
      if (options?.needs !== undefined) {
        const left = yield* deriveState(vmId);
        if (options.needs === "memory" ? left.hibernated !== true : left.status === "absent") {
          return yield* new VmNotRunningError({ vmId });
        }
      }
      // A start now would take the snapshot the server stop is about to write or just wrote.
      if (shutdownDeadline !== undefined) {
        return yield* new VmBootError({
          vmId,
          stage: "start",
          detail: "The server is stopping.",
        });
      }
      return undefined;
    });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* restore(Semaphore.take(entry.lock, 1));
        const handle = yield* restore(running).pipe(Effect.onError(() => release));
        if (handle !== undefined) {
          yield* release;
          return handle;
        }
        const start: VmStart = { launching: false, callerLeft: false };
        const fiber = yield* startVm(entry, options?.needs, start).pipe(
          Effect.interruptible,
          Effect.ensuring(release),
          Effect.forkIn(startsScope, { uninterruptible: true }),
        );
        return yield* restore(Fiber.join(fiber)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              start.callerLeft = true;
              if (!start.launching) fiber.interruptUnsafe();
            }),
          ),
        );
      }),
    );
  }, provideHost);

  const stop = Effect.fn("VmRuntime.stop")(function* (vmId: VmId) {
    yield* Effect.annotateCurrentSpan({ vmId });
    const entry = entryFor(vmId);
    yield* withLock(
      entry,
      Effect.gen(function* () {
        if (entry.vm !== undefined) yield* stopVm(entry, entry.vm);
        // A stop ends everything the agent started, hibernated or not.
        yield* locate(vmId).pipe(
          Effect.tap(discardHibernation),
          Effect.flatMap((paths) => fs.remove(paths.unstopped, { force: true })),
          Effect.catch((cause) =>
            Effect.logWarning("Could not discard a hibernated VM", { vmId, cause }),
          ),
        );
        yield* losePersistent(entry);
        yield* publish(vmId);
      }),
    );
  }, provideHost);

  /** Under the entry's lock. */
  const deleteLocked = Effect.fnUntraced(function* (
    entry: ThreadEntry,
    options?: { readonly forget?: true },
  ) {
    const { vmId } = entry;
    if (entry.vm !== undefined) yield* stopVm(entry, entry.vm);
    yield* losePersistent(entry);
    const forget = options?.forget === true;
    const deleteError = (cause: unknown) => new VmDeleteError({ vmId, cause });
    let existed = false;
    // Its contained directory and its slot's; both may exist mid-move.
    const places = [pathsFor(vmId, userHome)];
    const slot = yield* isolatedSlots.lookup(hostId(vmId)).pipe(Effect.mapError(deleteError));
    if (Option.isSome(slot)) places.push(pathsFor(vmId, isolatedHome, slot.value));
    for (const paths of places) {
      if (!(yield* exists(paths.directory))) continue;
      existed ||= !forget && ((yield* exists(paths.dataDisk)) || (yield* exists(paths.deleted)));
      // The disk before its layer link, which must outlive it.
      yield* fs.remove(paths.dataDisk, { force: true }).pipe(Effect.mapError(deleteError));
      yield* fs
        .remove(paths.directory, { recursive: true, force: true })
        .pipe(Effect.mapError(deleteError));
      if (paths.slot !== undefined) {
        yield* isolatedSlots.freeSlot(hostId(vmId));
      }
    }
    // The VM is gone either way; without the marker it reads as never created. It stays in
    // the T3 home: a slotted thread's slot is free again.
    if (existed) {
      const marker = pathsFor(vmId, userHome);
      yield* fs.makeDirectory(marker.directory, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.writeFile(marker.deleted, new Uint8Array())),
        Effect.catch((cause) => Effect.logWarning("Could not mark a deleted VM", { vmId, cause })),
      );
    }
    // A setup build of this thread's that a stopped server left behind.
    const buildId = setupBuildId(vmId);
    for (const home of homes) {
      const buildSlot =
        home.slots === undefined
          ? Option.none<number>()
          : yield* home.slots.lookup(hostId(buildId)).pipe(Effect.orElseSucceed(Option.none));
      const build = pathsFor(buildId, home, Option.getOrUndefined(buildSlot));
      if (!(yield* exists(build.directory))) continue;
      yield* settlePrevious(buildId, build).pipe(
        Effect.andThen(removeThreadDirectory(build)),
        Effect.andThen(freeBuildSlot(buildId, build)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not remove a stopped VM setup build", { vmId, cause }),
        ),
      );
    }
    entry.failure = undefined;
    yield* publish(vmId);
  });

  const deleteVm = Effect.fn("VmRuntime.delete")(function* (
    vmId: VmId,
    options?: { readonly forget?: true },
  ) {
    yield* Effect.annotateCurrentSpan({ vmId });
    const entry = entryFor(vmId);
    yield* withLock(entry, deleteLocked(entry, options));
    // Outside the thread's lock; a repository busy with a build sweeps itself after it.
    yield* userLayers.sweep;
  }, provideHost);

  // Under the lock. Only while it is due: an instance added since can have a VM of its own by now.
  const deleteDueLogin = Effect.fnUntraced(function* (entry: ThreadEntry, instanceId: string) {
    if (!(yield* loginRemovals.isDue(instanceId))) return;
    yield* deleteLocked(entry, { forget: true });
    yield* loginRemovals.done(instanceId);
  });
  const deleteRemovedLogin = Effect.fn("VmRuntime.deleteRemovedLogin")(function* (
    instanceId: string,
  ) {
    const entry = entryFor(loginVmId(instanceId));
    yield* withLock(entry, deleteDueLogin(entry, instanceId));
  }, provideHost);

  /** Not one that is still to be deleted. */
  const hasLoginVm = Effect.fn("VmRuntime.hasLoginVm")(function* (instanceId: string) {
    const { dataDisk } = yield* locate(loginVmId(instanceId));
    if (!(yield* exists(dataDisk))) return false;
    return !(yield* loginRemovals.isDue(instanceId).pipe(Effect.orElseSucceed(() => true)));
  }, provideHost);

  const deleteLoginVm = Effect.fn("VmRuntime.deleteLoginVm")(function* <A, E>(
    instanceId: string,
    save: Effect.Effect<A, E>,
  ) {
    const deleteError = (saved: boolean) => (cause: unknown) =>
      new VmLoginDeleteError({ instanceId, saved, cause });
    const removal = yield* Effect.gen(function* () {
      const { saved, written } = yield* loginRemovals
        .begin(instanceId, save)
        .pipe(Effect.mapError(deleteError(false)), Effect.uninterruptible);
      if (Exit.isSuccess(saved)) {
        yield* written.pipe(
          Effect.andThen(deleteRemovedLogin(instanceId)),
          Effect.mapError(deleteError(true)),
        );
      }
      return yield* saved;
    }).pipe(Effect.forkIn(layerScope, { startImmediately: true }));
    return yield* Fiber.join(removal);
  });

  const state = (vmId: VmId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.make(vmId),
          Stream.fromSubscription(subscription).pipe(Stream.filter((id) => id === vmId)),
        ).pipe(
          Stream.mapEffect(deriveState),
          Stream.changesWith(
            (left, right) =>
              left.status === right.status &&
              left.waitingFor === right.waitingFor &&
              left.imageProgress === right.imageProgress &&
              left.hibernated === right.hibernated &&
              left.deleted === right.deleted &&
              left.isolation === right.isolation &&
              left.failure?.message === right.failure?.message,
          ),
        );
      }),
    );

  const availability = Effect.gen(function* () {
    const host = yield* hostReport;
    if ("problem" in host) {
      return {
        available: false,
        reason: "flatpak-sandbox",
        broker: host.problem,
      } satisfies VmAvailability;
    }
    const { isolation, launcherPending } = yield* isolationStatus(
      yield* config.settings,
      host.report,
    );
    const images = yield* imageDirectory;
    const { availability } = yield* probeHost({
      imageDirectory: images,
      binaryDirectory: launcherHost.binaries ?? images,
      kvmDevice: KVM_DEVICE,
      searchPath: environment.PATH,
      missingGuestAgent: guestAgentProbe,
      buildsMissingImage: imageGate.buildsMissing,
      userManagerSocket,
      isolated: isolation.level === "isolated",
      reported: host.report,
      osRelease,
      aptSuite: config.aptSuite,
    });
    if (availability.reason === "unsupported-platform") return availability;
    return {
      ...availability,
      ...(launcherPending ? {} : { isolation }),
    } satisfies VmAvailability;
  });

  // Nothing is saved: the broker deletes the folder snapshots would go to. A VM a racing start
  // boots after its thread's stop here is stopped by the broker.
  const removeSetup = Effect.gen(function* () {
    const broker = launcherHost.broker;
    if (broker === undefined) return yield* new VmSetupRemoveError({ detail: NO_VM_SETUP });
    yield* Effect.forEach(
      Array.from(threads.values()),
      (entry) =>
        withLock(
          entry,
          Effect.suspend(() =>
            entry.vm === undefined ? Effect.void : stopVm(entry, entry.vm, "kill"),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* broker.removeSetup.pipe(
      Effect.mapError((error) => new VmSetupRemoveError({ detail: error.detail })),
    );
    for (const entry of threads.values()) entry.failure = undefined;
    yield* Effect.forEach(Array.from(threads.keys()), publish, { discard: true });
  }).pipe(provideHost, Effect.withSpan("VmRuntime.removeSetup"));

  // Every running VM hibernates, in use or not, by a deadline set at the first stop; a second
  // stop only takes VMs whose boot finished since. One another stop is already ending is left to
  // it, one still booting stops with its start's scope, and one not hibernated in time is killed, its
  // unfinished snapshot dropped with it.
  const stopAll = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    shutdownDeadline ??= startedAt + Duration.toMillis(config.shutdownLimit ?? SHUTDOWN_LIMIT);
    // One already hibernating counts too: the stop still waits for it.
    if (Array.from(threads.values()).some((entry) => entry.vm !== undefined)) {
      config.onShutdownSave?.();
    }
    const running = Array.from(threads.values()).flatMap((entry) =>
      entry.vm === undefined || entry.vm.stopping ? [] : [{ entry, vm: entry.vm }],
    );
    if (running.length === 0) return;
    yield* Effect.forEach(
      running,
      ({ entry, vm }) =>
        withLock(
          entry,
          Effect.suspend(() =>
            entry.vm === vm && !vm.stopping ? hibernate(entry, vm, "shutdown") : Effect.void,
          ),
        ),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeoutOption(Math.max(0, shutdownDeadline - startedAt)));
    yield* Effect.forEach(
      running,
      ({ entry, vm }) =>
        Effect.suspend(() =>
          entry.vm === vm && !vm.stopping ? stopVm(entry, vm, "kill") : Effect.void,
        ),
      { concurrency: "unbounded", discard: true },
    );
    // Counted on disk: a hibernate the deadline cut off may still have finished.
    const hibernated = (yield* Effect.forEach(running, ({ vm }) =>
      fs.exists(vm.paths.snapshot.state).pipe(Effect.orElseSucceed(() => false)),
    )).filter(Boolean).length;
    yield* Effect.logInfo("Stopped VMs with the server", {
      hibernated,
      stopped: running.length - hibernated,
      seconds: ((yield* Clock.currentTimeMillis) - startedAt) / 1000,
    });
  }).pipe(Effect.ignore, provideHost);
  // The server can take far longer than VMs get to finish shutting down, so VMs stop as soon as
  // the shutdown signal arrives rather than when this layer closes.
  let signalStop: Fiber.Fiber<void> | undefined;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      onShutdownSignal(() => {
        signalStop ??= runFork(Effect.suspend(() => stopAll));
      }),
    ),
    (remove) => Effect.sync(remove),
  );
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() =>
      signalStop === undefined ? stopAll : Fiber.await(signalStop).pipe(Effect.asVoid),
    ).pipe(
      // Then any whose start was done only during that stop.
      Effect.andThen(Scope.close(startsScope, Exit.void)),
      Effect.andThen(stopAll),
    ),
  );

  yield* expireHibernations;
  yield* Effect.sleep(HIBERNATION_EXPIRY_SWEEP).pipe(
    Effect.andThen(expireHibernations),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  yield* loginRemovals.left(hasProviderInstance).pipe(
    Effect.flatMap(
      Effect.forEach((instanceId) =>
        deleteRemovedLogin(instanceId).pipe(
          Effect.andThen(
            Effect.logInfo("Deleted the login VM of a provider that was removed earlier", {
              instanceId,
            }),
          ),
          Effect.ignoreCause({ log: true }),
        ),
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(layerScope),
  );

  // A client picks its threads' ids, and one like a login VM's would open that VM to the app.
  const isThreadVm = (vmId: VmId) => loginVmInstance(vmId) === undefined;
  return {
    availability: availability.pipe(provideHost),
    ensure: (vmId: VmId, options?: VmEnsureOptions) =>
      isThreadVm(vmId)
        ? ensure(vmId, options)
        : Effect.fail(
            new VmBootError({ vmId, stage: "start", detail: "A thread can't have this id." }),
          ),
    loginVm: (instanceId: string) => ensure(loginVmId(instanceId)),
    hasLoginVm,
    deleteLoginVm,
    peek: (vmId: VmId, input: VmCommand) =>
      isThreadVm(vmId) ? peek(vmId, input).pipe(provideHost) : Effect.undefined,
    stop: (vmId: VmId) => (isThreadVm(vmId) ? stop(vmId) : Effect.void),
    delete: (vmId: VmId, options?: { readonly forget?: true }) =>
      isThreadVm(vmId) ? deleteVm(vmId, options) : Effect.void,
    state: (vmId: VmId): Stream.Stream<VmState> =>
      isThreadVm(vmId) ? state(vmId) : Stream.make({ status: "absent" }),
    setupRemakes: Stream.fromPubSub(setupRemakes),
    freshStarts: Stream.fromPubSub(freshStarts),
    removeSetup,
  };
});

export const layer = Layer.effect(VmRuntime, make);
