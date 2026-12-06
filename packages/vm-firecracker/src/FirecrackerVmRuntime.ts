/**
 * `VmRuntime` on Firecracker: one VM per thread, a shared read-only rootfs, a per-thread
 * data disk over a shared project layer, guest commands over ssh through the vsock socket.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem has no statfs.
import * as NodeFSP from "node:fs/promises";

import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { ThreadId, type VmSettings, type VmState } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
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
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { probeHost, type VmHostFiles, type VmHostTools } from "./availability.ts";
import {
  apiAnswers,
  createSnapshot,
  firecrackerConfigJson,
  guestSshAnswers,
  loadSnapshot,
  PROXY_VSOCK_PORT,
  sendCtrlAltDel,
  setVmPaused,
  type VmSnapshotFiles,
} from "./firecracker.ts";
import { GuestArchiveError, replaceDirectoryFromTar } from "./guestTar.ts";
import {
  changedHibernationInputs,
  encodeHibernationInputs,
  hibernationInputs,
} from "./hibernationInputs.ts";
import {
  expiredHibernations,
  planHibernationRoom,
  type HibernationUsage,
} from "./hibernationLimits.ts";
import { makeProjectLayers, THREAD_LAYER_FILE } from "./projectLayers.ts";
import {
  isAlive,
  killRecorded,
  processIdentity,
  readRecord,
  reapOrphans,
  RECORD_FILE,
  removeRecord,
  vmRuntimeRoot,
  writeRecord,
} from "./processRecords.ts";
import {
  guestCommandLine,
  SESSION_MARKER,
  signalSessionCommand,
  sshArguments,
  sshEnvironment,
  type SshTarget,
} from "./ssh.ts";
import {
  shortHash,
  threadDirectoryName,
  VmBootError,
  VmInUseError,
  VmCommandError,
  VmDeleteError,
  VmNotRunningError,
  VmProxyHandler,
  VmPullError,
  VmClaudeSource,
  VmImageGate,
  VmRepositorySource,
  VmRuntime,
  VmRuntimeConfig,
  VmUnavailableError,
  type VmCommand,
  type VmHandle,
  type VmProcess,
  type VmSignal,
} from "./VmRuntime.ts";

const KVM_DEVICE = "/dev/kvm";
const BOOT_TIMEOUT = Duration.seconds(30);
const GRACEFUL_STOP = Duration.millis(2500);
const GUEST_SYNC_TIMEOUT = Duration.seconds(10);
const TERMINATE_GRACE = Duration.seconds(2);
const MAX_EXEC_OUTPUT = 4 * 1024 * 1024;
// A guest that floods its console must not fill the host disk.
const SERIAL_LOG_LIMIT = 8 * 1024 * 1024;
const MAX_UNIX_SOCKET_PATH = 107;
const GUEST_PATH_MISSING = 66;
const HIBERNATION_EXPIRY_SWEEP = Duration.hours(1);
const SHUTDOWN_LIMIT = Duration.seconds(15);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const isGuestArchiveError = Schema.is(GuestArchiveError);
const isThreadId = Schema.is(ThreadId);
const HASHED_DIRECTORY = /^id-[0-9a-f]{16}$/u;

/** A host-side boot step failed; the cause of a `VmBootError`. */
class VmHostStepError extends Schema.TaggedError<VmHostStepError>()("VmHostStepError", {
  // `repository`: the thread has no repository and branch to layer a new disk over.
  step: Schema.Literals([
    "ssh-keygen",
    "mkfs.ext4",
    "repository",
    "socket-path",
    "runtime-directory",
  ]),
  exitCode: Schema.optional(Schema.Number),
}) {}

interface ThreadPaths {
  readonly directory: string;
  readonly dataDisk: string;
  readonly layer: string;
  readonly keys: string;
  readonly clientKey: string;
  readonly knownHosts: string;
  readonly config: string;
  readonly serialLog: string;
  readonly record: string;
  /**
   * `snapshot.state` makes the VM restorable and only exists complete and unused. `snapshot.memory`
   * stays while the VM that loaded or last snapshotted it runs, as the file its next diff writes into.
   */
  readonly hibernation: string;
  readonly snapshot: VmSnapshotFiles;
  readonly pendingState: string;
  /** What the snapshot was booted over; written before `snapshot.state`, which needs it to restore. */
  readonly inputs: string;
  readonly runtime: string;
  readonly apiSocket: string;
  readonly vsock: string;
  readonly proxySocket: string;
}

interface RunningVm {
  readonly threadId: ThreadId;
  readonly paths: ThreadPaths;
  readonly scope: Scope.Closeable;
  readonly firecracker: ChildProcessSpawner.ChildProcessHandle;
  readonly exited: Deferred.Deferred<void>;
  readonly guestCid: number;
  readonly ssh: { readonly path: string; readonly target: SshTarget };
  /** Guest connections open through the proxy socket; a restore would close them. */
  readonly proxyConnections: { open: number };
  /** Its encoded `HibernationInputs`, recorded beside each snapshot. */
  readonly inputs: string;
  readonly memoryBytes: number;
  leases: number;
  /** The guest session ids of open spawned commands. */
  readonly sessions: Set<number>;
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
  /** Undefined for a directory no thread known to this server resolves to. */
  readonly threadId: ThreadId | undefined;
}

interface ThreadEntry {
  readonly threadId: ThreadId;
  readonly lock: Semaphore.Semaphore;
  transition: "starting" | "stopping" | undefined;
  waitingFor: VmState["waitingFor"];
  vm: RunningVm | undefined;
  failure: VmState["failure"];
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left);
  joined.set(right, left.length);
  return joined;
}

const make = Effect.gen(function* () {
  const config = yield* VmRuntimeConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const agentScope = yield* AgentScope;
  const proxyHandler = yield* VmProxyHandler;
  const repositoryFor = yield* VmRepositorySource;
  const claudeFor = yield* VmClaudeSource;
  const imageGate = yield* VmImageGate;
  const environment = yield* HostProcess.Environment;
  const nodePath = yield* HostProcess.ExecutablePath;
  const userId = yield* HostProcess.UserId;
  const layerContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // Only these: the full layer context carries the layer's Scope, which would replace a caller's
  // (a spawn's process and idle lease would then live until the server stops).
  const provideHost = Effect.provideContext(
    Context.pick(FileSystem.FileSystem, Path.Path)(layerContext),
  );
  const runFork = Effect.runForkWith(layerContext);
  const layerScope = yield* Effect.scope;
  // Every VM's scope forks from this one, so the graceful stop below runs before any of them closes.
  const vmsScope = yield* Scope.fork(layerScope);

  const threadsDirectory = path.join(config.baseDir, "vm", "threads");
  const runtimeRoot = yield* vmRuntimeRoot;
  const ownerStartTime = yield* processIdentity(process.pid);

  yield* reapOrphans({ threadsDirectory, runtimeRoot });
  const layers = yield* makeProjectLayers({
    directory: path.join(config.baseDir, "vm", "layers"),
    searchPath: environment.PATH,
  });
  yield* layers.sweep;

  const threads = new Map<ThreadId, ThreadEntry>();
  const changes = yield* PubSub.unbounded<ThreadId>();
  const usedCids = new Set<number>();

  const entryFor = (threadId: ThreadId): ThreadEntry => {
    let entry = threads.get(threadId);
    if (entry === undefined) {
      entry = {
        threadId,
        lock: Semaphore.makeUnsafe(1),
        transition: undefined,
        waitingFor: undefined,
        vm: undefined,
        failure: undefined,
      };
      threads.set(threadId, entry);
    }
    return entry;
  };

  const pathsFor = (threadId: ThreadId): ThreadPaths => {
    const directory = path.join(threadsDirectory, threadDirectoryName(threadId));
    const keys = path.join(directory, "keys");
    const runtime = path.join(runtimeRoot, shortHash(`${config.stateDir}\0${threadId}`));
    const vsock = path.join(runtime, "v.sock");
    const hibernation = path.join(directory, "hibernation");
    return {
      directory,
      dataDisk: path.join(directory, "data.ext4"),
      layer: path.join(directory, THREAD_LAYER_FILE),
      keys,
      clientKey: path.join(keys, "client_key"),
      knownHosts: path.join(keys, "known_hosts"),
      config: path.join(directory, "firecracker.json"),
      serialLog: path.join(directory, "serial.log"),
      record: path.join(directory, RECORD_FILE),
      hibernation,
      snapshot: {
        state: path.join(hibernation, "vmstate"),
        memory: path.join(hibernation, "memory"),
      },
      pendingState: path.join(hibernation, "vmstate.pending"),
      inputs: path.join(hibernation, "inputs"),
      runtime,
      apiSocket: path.join(runtime, "api.sock"),
      vsock,
      proxySocket: `${vsock}_${PROXY_VSOCK_PORT}`,
    };
  };

  const publish = (threadId: ThreadId) => PubSub.publish(changes, threadId).pipe(Effect.asVoid);

  const deriveState = Effect.fnUntraced(function* (threadId: ThreadId): Effect.fn.Return<VmState> {
    const entry = threads.get(threadId);
    if (entry?.transition !== undefined) {
      return {
        status: entry.transition,
        ...(entry.waitingFor === undefined ? {} : { waitingFor: entry.waitingFor }),
      };
    }
    if (entry?.vm !== undefined) return { status: "running" };
    const paths = pathsFor(threadId);
    const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    const hasDisk = yield* exists(paths.dataDisk);
    const hibernated = hasDisk && (yield* exists(paths.snapshot.state));
    return {
      status: hasDisk ? "stopped" : "absent",
      ...(hibernated ? { hibernated } : {}),
      ...(entry?.failure === undefined ? {} : { failure: entry.failure }),
    };
  });

  const allocateCid = () => {
    let cid = 3;
    while (usedCids.has(cid)) cid += 1;
    usedCids.add(cid);
    return cid;
  };

  const runTool = Effect.fn("VmRuntime.runTool")(function* (
    step: "ssh-keygen" | "mkfs.ext4",
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(command, args, { env: { PATH: "/usr/bin:/bin" }, extendEnv: false }),
    );
    if (exitCode !== 0) return yield* new VmHostStepError({ step, exitCode });
  });

  // The data disk carries the guest's sshd host key and our client key (the guest
  // image's init copies them out); the host keeps the client key and pins the host key.
  const createDisk = Effect.fn("VmRuntime.createDisk")(function* (
    paths: ThreadPaths,
    tools: VmHostTools,
    diskGib: number,
  ) {
    const staging = path.join(paths.directory, "staging");
    const hostKey = path.join(staging, "t3", "ssh_host_ed25519_key");
    yield* fs.remove(staging, { recursive: true, force: true });
    yield* fs.remove(paths.keys, { recursive: true, force: true });
    yield* fs.makeDirectory(path.join(staging, "t3"), { recursive: true, mode: 0o700 });
    yield* fs.makeDirectory(paths.keys, { recursive: true, mode: 0o700 });
    const keygen = (file: string, comment: string) =>
      runTool("ssh-keygen", tools.sshKeygen, [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        comment,
        "-f",
        file,
      ]);
    yield* keygen(hostKey, "t3-vm-host");
    yield* keygen(paths.clientKey, "t3-vm-client");
    const hostPublic = (yield* fs.readFileString(`${hostKey}.pub`)).trim().split(" ");
    yield* fs.writeFileString(paths.knownHosts, `t3-vm ${hostPublic[0]} ${hostPublic[1]}\n`);
    yield* fs.copyFile(`${paths.clientKey}.pub`, path.join(staging, "t3", "authorized_keys"));
    yield* fs.remove(`${hostKey}.pub`);
    const pending = `${paths.dataDisk}.pending`;
    yield* fs.remove(pending, { force: true });
    // Sized first, mkfs discards it and trusts the zeros, so neither it nor the guest's lazy init
    // writes the inode tables (about 320 MiB at 20 GiB); a small, unzeroed journal for the same.
    yield* fs.writeFile(pending, new Uint8Array());
    yield* fs.truncate(pending, diskGib * 1024 ** 3);
    yield* runTool("mkfs.ext4", tools.mkfsExt4, [
      "-q",
      "-E",
      "lazy_journal_init=1",
      "-J",
      "size=32",
      "-d",
      staging,
      "-L",
      "t3-data",
      pending,
    ]);
    yield* fs.rename(pending, paths.dataDisk);
    yield* fs.remove(staging, { recursive: true, force: true });
  });

  // Sockets live in a short runtime directory only we can enter.
  const prepareRuntimeDirectory = Effect.fn("VmRuntime.prepareRuntimeDirectory")(function* (
    paths: ThreadPaths,
  ) {
    if (encoder.encode(paths.proxySocket).length > MAX_UNIX_SOCKET_PATH) {
      return yield* new VmHostStepError({ step: "socket-path" });
    }
    yield* fs.makeDirectory(runtimeRoot, { recursive: true, mode: 0o700 });
    const root = yield* fs.lstat(runtimeRoot);
    const ownedByUs = Option.getOrUndefined(root.uid) === userId;
    if (root.type !== "Directory" || !ownedByUs || (root.mode & 0o077) !== 0) {
      return yield* new VmHostStepError({ step: "runtime-directory" });
    }
    yield* fs.remove(paths.runtime, { recursive: true, force: true });
    yield* fs.makeDirectory(paths.runtime, { mode: 0o700 });
  });

  // A snapshot is only valid over the disk as the guest left it, so none may outlive a cold boot.
  const discardHibernation = (paths: ThreadPaths) =>
    fs.remove(paths.hibernation, { recursive: true, force: true });

  // A paused guest never sees the shutdown request, so it is killed straight away. Any stop but a
  // hibernate drops `memory`: the guest ran on past it, so it no longer matches the disk.
  const stopVm = Effect.fn("VmRuntime.stopVm")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    how: "graceful" | "kill" | "hibernated" = "graceful",
  ) {
    vm.stopping = true;
    entry.transition = "stopping";
    yield* publish(entry.threadId);
    const timer = vm.idleTimer;
    vm.idleTimer = undefined;
    if (timer !== undefined) yield* Fiber.interrupt(timer);
    const exitedInTime =
      how === "graceful" && vm.paused === undefined && (yield* sendCtrlAltDel(vm.paths.apiSocket))
        ? Option.isSome(yield* Deferred.await(vm.exited).pipe(Effect.timeoutOption(GRACEFUL_STOP)))
        : false;
    if (!exitedInTime) {
      yield* vm.firecracker.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      yield* Deferred.await(vm.exited).pipe(Effect.timeoutOption("1 second"));
    }
    yield* Scope.close(vm.scope, Exit.void);
    const record = yield* readRecord(vm.paths.record);
    if (Option.isSome(record)) {
      yield* removeRecord({ file: vm.paths.record, record: record.value, runtimeRoot });
    }
    yield* fs.remove(vm.paths.runtime, { recursive: true, force: true }).pipe(Effect.ignore);
    if (how !== "hibernated") yield* discardHibernation(vm.paths).pipe(Effect.ignore);
    usedCids.delete(vm.guestCid);
    if (entry.vm === vm) entry.vm = undefined;
    entry.transition = undefined;
    yield* publish(entry.threadId);
  }, Effect.uninterruptible);

  const withLock = <A, E, R>(entry: ThreadEntry, effect: Effect.Effect<A, E, R>) =>
    Semaphore.withPermit(entry.lock, effect);

  // Another server sharing the T3 home may run it; only its record says so.
  const isRunning = Effect.fnUntraced(function* (threadId: ThreadId, paths: ThreadPaths) {
    if (threads.get(threadId)?.vm !== undefined) return true;
    const record = yield* readRecord(paths.record);
    return Option.isSome(record) && (yield* isAlive(record.value.firecracker));
  });

  const vmstateTime = (paths: ThreadPaths) =>
    fs.stat(paths.snapshot.state).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );

  // A name only resolves to the thread whose lock guards it: `id-<hash>` names belong to threads
  // this server knows, any other valid name is its thread's id.
  const threadIdOf = (known: ReadonlyMap<string, ThreadId>, name: string) =>
    known.get(name) ??
    (isThreadId(name) && threadDirectoryName(name) === name && !HASHED_DIRECTORY.test(name)
      ? name
      : undefined);

  const hibernationUsage = Effect.fnUntraced(function* (
    known: ReadonlyMap<string, ThreadId>,
    name: string,
  ) {
    const threadId = threadIdOf(known, name);
    const hibernation = path.join(threadsDirectory, name, "hibernation");
    const files = yield* fs.readDirectory(hibernation).pipe(Effect.option);
    if (Option.isNone(files)) return [];
    let allocated = 0;
    for (const file of files.value) {
      const info = yield* fs.stat(path.join(hibernation, file)).pipe(Effect.option);
      if (Option.isSome(info)) {
        allocated += Number(Option.getOrElse(info.value.blocks, () => 0)) * 512;
      }
    }
    const paths = threadId === undefined ? undefined : pathsFor(threadId);
    const usage: ScannedUsage = {
      directory: name,
      threadId,
      allocated,
      hibernatedAt: paths === undefined ? undefined : yield* vmstateTime(paths),
      droppable:
        threadId !== undefined && paths !== undefined && !(yield* isRunning(threadId, paths)),
    };
    return [usage];
  });

  const hibernationUsages = Effect.suspend(() => {
    const known = new Map(Array.from(threads.keys(), (id) => [threadDirectoryName(id), id]));
    return fs.readDirectory(threadsDirectory).pipe(
      Effect.orElseSucceed(() => []),
      Effect.flatMap((names) =>
        Effect.forEach(names, (name) => hibernationUsage(known, name), { concurrency: 8 }),
      ),
      Effect.map((usages) => usages.flat()),
    );
  });

  // Never waits for another thread's lock: one that holds it is starting or hibernating, and a
  // hibernate holding its own lock would deadlock with another doing the same.
  const dropSnapshot = (usage: ScannedUsage, reason: "expired" | "disk-space") => {
    const threadId = usage.threadId;
    if (threadId === undefined) return Effect.succeed(false);
    const paths = pathsFor(threadId);
    return Semaphore.withPermitsIfAvailable(
      entryFor(threadId).lock,
      1,
    )(
      Effect.gen(function* () {
        // It may have restored, or restored and hibernated again, since it was measured.
        const unchanged =
          !(yield* isRunning(threadId, paths)) &&
          (yield* vmstateTime(paths)) === usage.hibernatedAt;
        if (!unchanged) return false;
        yield* discardHibernation(paths).pipe(Effect.ensuring(publish(threadId)));
        yield* Effect.logInfo("Dropped a hibernated VM's snapshot", { threadId, reason });
        return true;
      }),
    ).pipe(
      Effect.map(Option.getOrElse(() => false)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not drop a hibernated VM's snapshot", { threadId, cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
  };

  const expireHibernations = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const usages = yield* hibernationUsages;
    yield* Effect.forEach(expiredHibernations(usages, now), (usage) =>
      dropSnapshot(usage, "expired"),
    );
  });

  // Snapshots being written, by directory: each may grow its directory to its VM's memory size,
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
  const makeHibernationRoom = Effect.fnUntraced(function* (threadId: ThreadId, vm: RunningVm) {
    const directory = threadDirectoryName(threadId);
    const scanned = yield* hibernationUsages;
    const allocatedOf = (name: string) =>
      scanned.find((usage) => usage.directory === name)?.allocated ?? 0;
    const reserved = Array.from(reservedRoom).filter(([name]) => name !== directory);
    let usages: ReadonlyArray<ScannedUsage> = [
      ...scanned.map((usage) => {
        const reservation = reservedRoom.get(usage.directory);
        return reservation === undefined
          ? usage
          : { ...usage, allocated: Math.max(usage.allocated, reservation.bytes) };
      }),
      ...reserved
        .filter(([name]) => !scanned.some((usage) => usage.directory === name))
        .map(([name, reservation]) => ({
          directory: name,
          threadId: undefined,
          allocated: reservation.bytes,
          hibernatedAt: undefined,
          droppable: false,
        })),
    ];
    const disk = yield* Effect.tryPromise({
      try: () => NodeFSP.statfs(threadsDirectory),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "statfs",
          pathOrDescriptor: threadsDirectory,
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
          yield* Effect.logWarning("No room on disk to hibernate a VM", { threadId, freeBytes });
        } else {
          reservedRoom.set(directory, {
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
   * Snapshots a VM's memory and stops it, so what the agent left running is still there next
   * start. A restore resets vsock, so ssh sessions (leases) and guest connections through the
   * proxy must not span it: an idle VM that has either keeps running. At shutdown they close
   * with the server anyway. Under the thread's lock.
   */
  const hibernate = Effect.fn("VmRuntime.hibernate")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    reason: "idle" | "shutdown",
  ) {
    const threadId = entry.threadId;
    yield* Effect.annotateCurrentSpan({ threadId, reason });
    const paths = vm.paths;
    const inUse = () => reason === "idle" && (vm.leases > 0 || vm.proxyConnections.open > 0);
    // A shutdown has no time for a graceful stop within its limit.
    const stopHow = reason === "shutdown" ? "kill" : "graceful";
    // A cold boot after a failed restore then finds the disk as a clean shutdown leaves it.
    yield* runHelperCommand(vm, ["sync"], "exec").pipe(
      Effect.timeout(GUEST_SYNC_TIMEOUT),
      Effect.ignore,
    );
    // Their processes would outlive the restore, beside the ones recovery starts in their place.
    if (reason === "shutdown" && vm.sessions.size > 0) {
      yield* runHelperCommand(
        vm,
        signalSessionCommand(Array.from(vm.sessions), "SIGKILL"),
        "kill",
      ).pipe(Effect.timeout(GUEST_SYNC_TIMEOUT), Effect.ignore);
    }
    const awake = yield* Deferred.make<void>();
    vm.paused = awake;
    const wake = Effect.suspend(() => {
      if (vm.paused === awake) vm.paused = undefined;
      return Deferred.succeed(awake, undefined);
    });
    const dropPending = fs.remove(paths.pendingState, { force: true }).pipe(Effect.ignore);
    const releaseRoom = Effect.sync(() => reservedRoom.delete(threadDirectoryName(threadId)));

    yield* Effect.gen(function* () {
      // A paused guest opens nothing new; a request from here on waits for the outcome.
      const paused = !vm.stopping && (yield* setVmPaused(paths.apiSocket, true));
      const idle = paused && !inUse();
      if (idle) yield* Effect.logDebug("Snapshotting a VM", { threadId, reason });
      const created =
        idle &&
        (yield* makeHibernationRoom(threadId, vm).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not measure the room to hibernate a VM", {
              threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        )) &&
        (yield* fs.makeDirectory(paths.hibernation, { recursive: true, mode: 0o700 }).pipe(
          Effect.andThen(fs.writeFileString(paths.inputs, vm.inputs)),
          Effect.andThen(fs.exists(paths.snapshot.memory)),
          // A diff without its base would restore a guest missing every page it left out.
          Effect.flatMap((hasBase) =>
            createSnapshot(
              paths.apiSocket,
              { state: paths.pendingState, memory: paths.snapshot.memory },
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
                Effect.logWarning("Could not keep a hibernated VM's snapshot", { threadId, cause }),
              ),
              Effect.isSuccess,
            );
            yield* stopVm(entry, vm, kept ? "hibernated" : "kill");
            if (kept && reason === "idle")
              yield* Effect.logInfo("Hibernated an idle VM", { threadId });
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
          threadId,
        });
        return yield* stopVm(entry, vm, stopHow);
      }
      yield* wake;
      // As the idle stop did before hibernation; a VM in use retries at its next idle timeout.
      if ((!paused || (idle && !created)) && !inUse()) {
        yield* Effect.logWarning("Could not hibernate a VM; stopping it", { threadId, reason });
        return yield* stopVm(entry, vm, stopHow);
      }
      yield* Effect.logInfo("Kept an idle VM running: it has open sessions or connections", {
        threadId,
        sessions: vm.leases,
        connections: vm.proxyConnections.open,
      });
      yield* scheduleIdleStop(entry, vm);
    }).pipe(Effect.ensuring(Effect.andThen(releaseRoom, wake)));
  });

  const scheduleIdleStop = Effect.fnUntraced(function* (
    entry: ThreadEntry,
    vm: RunningVm,
  ): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    if (vm.leases > 0 || vm.stopping || vm.idleTimer !== undefined) return;
    const settings = yield* config.settings;
    vm.idleTimer = yield* Effect.sleep(Duration.minutes(settings.idleTimeoutMinutes)).pipe(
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
            : Effect.fail(new VmNotRunningError({ threadId: vm.threadId })),
        ),
      ),
    );

  const boot = Effect.fn("VmRuntime.boot")(function* (
    entry: ThreadEntry,
    files: VmHostFiles,
    tools: VmHostTools,
    settings: VmSettings,
  ) {
    const threadId = entry.threadId;
    const paths = pathsFor(threadId);
    const fail = (stage: VmBootError["stage"]) => (cause: unknown) =>
      new VmBootError({ threadId, stage, cause });

    const previous = yield* readRecord(paths.record);
    if (Option.isSome(previous)) {
      const owner = previous.value.owner;
      if (
        (yield* isAlive(previous.value.firecracker)) &&
        owner.pid !== process.pid &&
        (yield* isAlive(owner))
      ) {
        return yield* new VmInUseError({ threadId });
      }
      yield* killRecorded(previous.value.firecracker);
      yield* removeRecord({ file: paths.record, record: previous.value, runtimeRoot });
    }

    yield* fs
      .makeDirectory(paths.directory, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(fail("disk")));
    const createdDisk = !(yield* fs.exists(paths.dataDisk).pipe(Effect.mapError(fail("disk"))));
    // The layer link first: an overlay is only valid over the layer it was made over, so a disk
    // never exists without its link, and the link never changes while the disk does.
    if (createdDisk) {
      yield* Effect.gen(function* () {
        const repository = yield* repositoryFor(threadId);
        if (repository === undefined) return yield* new VmHostStepError({ step: "repository" });
        yield* layers.link({ repository, target: paths.layer, tools });
        yield* createDisk(paths, tools, settings.diskGib);
      }).pipe(Effect.mapError(fail("disk")));
    }
    const claude = yield* claudeFor(threadId).pipe(
      Effect.mapError(
        (cause) => new VmBootError({ threadId, stage: "start", cause, detail: cause.message }),
      ),
    );

    const currentInputs = hibernationInputs({
      firecracker: files.firecracker,
      kernel: files.kernel,
      rootfs: files.rootfs,
      layer: paths.layer,
      claude,
      dataDisk: paths.dataDisk,
      vsockPath: paths.vsock,
      vcpuCount: settings.vcpuCount,
      memoryMib: settings.memoryMib,
    });
    // Taken before Firecracker opens the files, so a snapshot records what its VM runs over.
    const current = yield* currentInputs;
    const inputs = yield* encodeHibernationInputs(current);

    // From its config (a cold boot) or from the thread's hibernation, which names the same paths.
    const launch = Effect.fnUntraced(function* (restore: VmSnapshotFiles | undefined) {
      const guestCid = allocateCid();
      const scope = yield* Scope.fork(vmsScope);
      const exited = yield* Deferred.make<void>();
      const proxyConnections = { open: 0 };
      const started = Effect.gen(function* () {
        yield* prepareRuntimeDirectory(paths);
        if (restore === undefined) {
          yield* fs.writeFileString(
            paths.config,
            yield* firecrackerConfigJson({
              kernel: files.kernel,
              rootfs: files.rootfs,
              dataDisk: paths.dataDisk,
              layer: paths.layer,
              claude,
              vcpuCount: settings.vcpuCount,
              memoryMib: settings.memoryMib,
              guestCid,
              vsockPath: paths.vsock,
            }),
          );
        }
        // Listening before the guest runs: a restored guest may connect at once.
        if (proxyHandler !== undefined) {
          const server = yield* NodeSocketServer.make({ path: paths.proxySocket });
          yield* server
            .run((socket) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  proxyConnections.open += 1;
                }),
                () => proxyHandler({ threadId, socket }),
                () =>
                  Effect.sync(() => {
                    proxyConnections.open -= 1;
                  }),
              ),
            )
            .pipe(Effect.ignore, Effect.forkScoped);
        }
        // In the server's own agent slice, under its memory limits; never a thread's scope, which a
        // session reopen forgets. Every launch step execs, so the pid stays Firecracker's.
        const wrapped = yield* agentScope.wrap({
          command: files.firecracker,
          args:
            restore === undefined
              ? ["--api-sock", paths.apiSocket, "--config-file", paths.config]
              : ["--api-sock", paths.apiSocket],
          name: "firecracker",
          env: {},
        });
        const firecracker = yield* spawner.spawn(
          ChildProcess.make(wrapped.command, wrapped.args, {
            cwd: paths.directory,
            env: {},
            extendEnv: false,
            stdin: "ignore",
            killSignal: "SIGKILL",
          }),
        );
        const serialLog = yield* fs.open(paths.serialLog, { flag: "w", mode: 0o600 });
        yield* firecracker.all.pipe(
          Stream.mapAccum(
            () => 0,
            (written, chunk): readonly [number, ReadonlyArray<Uint8Array>] =>
              written >= SERIAL_LOG_LIMIT
                ? [written, []]
                : [written + chunk.length, [chunk.subarray(0, SERIAL_LOG_LIMIT - written)]],
          ),
          Stream.runForEach((chunk) => serialLog.writeAll(chunk).pipe(Effect.ignore)),
          Effect.ignore,
          Effect.forkScoped,
        );
        return firecracker;
      }).pipe(Scope.provide(scope), Effect.mapError(fail("start")));

      // Closing the scope waits for Firecracker to exit, so a cold boot after a failed restore
      // never shares the disk with it.
      const cleanup = Effect.gen(function* () {
        yield* Scope.close(scope, Exit.void);
        yield* fs.remove(paths.runtime, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* fs.remove(paths.record, { force: true }).pipe(Effect.ignore);
        usedCids.delete(guestCid);
      });

      return yield* Effect.gen(function* () {
        const firecracker = yield* started;
        const vm: RunningVm = {
          threadId,
          paths,
          scope,
          firecracker,
          exited,
          guestCid,
          ssh: {
            path: tools.ssh,
            target: {
              identityFile: paths.clientKey,
              knownHostsFile: paths.knownHosts,
              vsockPath: paths.vsock,
              nodePath,
            },
          },
          proxyConnections,
          inputs,
          memoryBytes: settings.memoryMib * 1024 ** 2,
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
        yield* firecracker.exitCode.pipe(
          Effect.exit,
          Effect.andThen(Deferred.succeed(exited, undefined)),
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

        const startTime = yield* processIdentity(firecracker.pid);
        if (startTime === undefined || ownerStartTime === undefined) {
          return yield* new VmBootError({ threadId, stage: "start" });
        }
        yield* writeRecord(paths.record, {
          version: 1,
          stateDir: config.stateDir,
          owner: { pid: process.pid, startTime: ownerStartTime },
          firecracker: { pid: firecracker.pid, startTime },
          runtimeDirectory: paths.runtime,
        }).pipe(Effect.mapError(fail("start")));

        const untilExit = <A>(effect: Effect.Effect<A>, gone: A) =>
          effect.pipe(
            Effect.raceFirst(Deferred.await(exited).pipe(Effect.as(gone))),
            Effect.timeoutOption(BOOT_TIMEOUT),
            Effect.map(Option.getOrElse(() => gone)),
          );
        if (restore !== undefined) {
          const apiUp = yield* untilExit(
            apiAnswers(paths.apiSocket).pipe(
              Effect.repeat({ until: (up) => up, schedule: Schedule.spaced("5 millis") }),
            ),
            false,
          );
          if (!apiUp || !(yield* loadSnapshot(paths.apiSocket, restore))) {
            return yield* new VmBootError({ threadId, stage: "start" });
          }
          // The load reopened the files: they must still be those checked before the launch.
          const reopened = yield* currentInputs.pipe(
            Effect.flatMap((now) => changedHibernationInputs(inputs, now)),
          );
          if (reopened.length > 0) {
            return yield* new VmBootError({
              threadId,
              stage: "start",
              detail: `Inputs changed during the restore: ${reopened.join(", ")}.`,
            });
          }
          // Used once: gone before the guest runs, so the snapshot never outlives the disk it
          // matches. `memory` without it is only the next diff's base, never restorable.
          yield* fs.remove(paths.snapshot.state).pipe(Effect.mapError(fail("start")));
          if (!(yield* setVmPaused(paths.apiSocket, false))) {
            return yield* new VmBootError({ threadId, stage: "start" });
          }
        }

        const ready = yield* untilExit(
          guestSshAnswers(paths.vsock).pipe(
            Effect.repeat({
              until: (answered) => answered,
              schedule: Schedule.spaced("50 millis"),
            }),
          ),
          false,
        );
        if (!ready) return yield* new VmBootError({ threadId, stage: "connect" });
        return vm;
      }).pipe(Effect.onError(() => cleanup));
    });

    const changed =
      !createdDisk &&
      (yield* fs.exists(paths.snapshot.state).pipe(Effect.orElseSucceed(() => false)))
        ? yield* fs.readFileString(paths.inputs).pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((recorded) => changedHibernationInputs(recorded, current)),
          )
        : undefined;
    if (changed !== undefined && changed.length > 0) {
      yield* Effect.logInfo("Booting a hibernated VM instead of restoring it: its inputs changed", {
        threadId,
        changed,
      });
    }
    if (changed !== undefined && changed.length === 0) {
      const restored = yield* launch(paths.snapshot).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not restore a hibernated VM; booting it instead", {
            threadId,
            cause,
          }),
        ),
        Effect.option,
      );
      if (Option.isSome(restored)) {
        yield* Effect.logInfo("Restored a hibernated VM", { threadId });
        return { vm: restored.value, createdDisk };
      }
    }
    yield* discardHibernation(paths).pipe(Effect.mapError(fail("start")));
    return { vm: yield* launch(undefined), createdDisk };
  });

  // The guest command runs as its ssh session's leader; it reports its pid first on stderr.
  const spawnGuest = Effect.fn("VmRuntime.spawnGuest")(function* (
    entry: ThreadEntry,
    vm: RunningVm,
    input: VmCommand,
    operation: VmCommandError["operation"],
  ) {
    const commandError = (cause: unknown) =>
      new VmCommandError({ threadId: vm.threadId, operation, cause });
    yield* Effect.acquireRelease(acquireLease(vm), () => releaseLease(entry, vm));
    yield* awaitRunning(entry, vm);
    const remote = yield* Effect.try({
      try: () => guestCommandLine({ ...input, reportSession: true }),
      catch: commandError,
    });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(vm.ssh.path, [...sshArguments(vm.ssh.target, { tty: false }), remote], {
          cwd: vm.paths.directory,
          env: sshEnvironment(),
          extendEnv: false,
          forceKillAfter: "1 second",
        }),
      )
      .pipe(Effect.mapError(commandError));

    const session = yield* Deferred.make<number | undefined>();
    const stderr = yield* Queue.sliding<Uint8Array, VmCommandError | Cause.Done>(256);
    let pending: Uint8Array = new Uint8Array();
    let found = false;
    const forward = (chunk: Uint8Array) =>
      chunk.length === 0 ? Effect.void : Queue.offer(stderr, chunk).pipe(Effect.asVoid);
    yield* child.stderr.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          if (found) return yield* forward(chunk);
          pending = concatBytes(pending, chunk);
          for (let end = pending.indexOf(10); end >= 0 && !found; end = pending.indexOf(10)) {
            const line = decoder.decode(pending.subarray(0, end));
            if (line.startsWith(SESSION_MARKER)) {
              found = true;
              const pid = Number.parseInt(line.slice(SESSION_MARKER.length), 10);
              const leader = Number.isSafeInteger(pid) ? pid : undefined;
              if (leader !== undefined) vm.sessions.add(leader);
              yield* Deferred.succeed(session, leader);
            } else {
              yield* forward(pending.subarray(0, end + 1));
            }
            pending = pending.subarray(end + 1);
          }
          // ssh's own messages are short lines; anything else means there is no marker.
          if (!found && pending.length > 65_536) {
            found = true;
            yield* Deferred.succeed(session, undefined);
          }
          if (found) {
            yield* forward(pending);
            pending = new Uint8Array();
          }
        }),
      ),
      Effect.matchCauseEffect({
        onFailure: (cause) => Queue.fail(stderr, commandError(Cause.squash(cause))),
        onSuccess: () => forward(pending).pipe(Effect.andThen(Queue.end(stderr))),
      }),
      Effect.ensuring(Deferred.succeed(session, undefined)),
      // stderr ends with ssh, so with the session.
      Effect.ensuring(
        Deferred.await(session).pipe(
          Effect.map((leader) => leader !== undefined && vm.sessions.delete(leader)),
        ),
      ),
      Effect.forkScoped,
    );

    const exitCode = child.exitCode.pipe(Effect.map(Number), Effect.mapError(commandError));
    const kill = Effect.fn("VmRuntime.kill")(function* (signal: VmSignal = "SIGTERM") {
      const leader = yield* Deferred.await(session);
      if (leader === undefined || vm.stopping) {
        yield* child.kill({ killSignal: signal }).pipe(Effect.ignore);
        return;
      }
      yield* runHelperCommand(vm, signalSessionCommand([leader], signal), "kill");
    });
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (!(yield* child.isRunning.pipe(Effect.orElseSucceed(() => false)))) return;
        yield* kill("SIGTERM").pipe(Effect.ignore);
        const ended = yield* exitCode.pipe(
          Effect.timeoutOption(TERMINATE_GRACE),
          Effect.orElseSucceed(() => Option.some(-1)),
        );
        if (Option.isNone(ended)) yield* kill("SIGKILL").pipe(Effect.ignore);
      }).pipe(Effect.ignore),
    );

    return {
      stdin: child.stdin.pipe(Sink.mapError(commandError)),
      stdout: child.stdout.pipe(Stream.mapError(commandError)),
      stderr: Stream.fromQueue(stderr),
      exitCode,
      kill,
    } satisfies VmProcess;
  });

  // Host-side helper commands (kill, copy, pull); they hold no idle lease of their own.
  const runHelperCommand = Effect.fn("VmRuntime.runHelperCommand")(function* (
    vm: RunningVm,
    command: ReadonlyArray<string>,
    operation: VmCommandError["operation"],
  ) {
    const commandError = (cause: PlatformError.PlatformError) =>
      new VmCommandError({ threadId: vm.threadId, operation, cause });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          vm.ssh.path,
          [
            ...sshArguments(vm.ssh.target, { tty: false }),
            guestCommandLine({ command, reportSession: false }),
          ],
          { cwd: vm.paths.directory, env: sshEnvironment(), extendEnv: false, stdin: "ignore" },
        ),
      )
      .pipe(Effect.mapError(commandError));
    yield* child.exitCode.pipe(Effect.mapError(commandError));
  }, Effect.scoped);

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
    threadId: vm.threadId,
    createdDisk,
    spawn: (input) => spawnGuest(entry, vm, input, "spawn").pipe(provideHost),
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
      const opened = Effect.gen(function* () {
        yield* awaitRunning(entry, vm);
        const remote = yield* Effect.try({
          try: () =>
            guestCommandLine({
              command: ["/bin/bash", "-l"],
              env: { TERM: "xterm-256color", ...input.env },
              cwd: input.cwd,
              reportSession: false,
            }),
          catch: (cause) =>
            new VmCommandError({ threadId: vm.threadId, operation: "openPty", cause }),
        });
        // A host PTY around ssh -tt: resizing it reaches the guest as a window change.
        const pty = yield* ptyAdapter
          .spawn({
            shell: vm.ssh.path,
            args: [...sshArguments(vm.ssh.target, { tty: true }), remote],
            cwd: vm.paths.directory,
            cols: input.cols,
            rows: input.rows,
            env: sshEnvironment(),
          })
          .pipe(
            Effect.mapError(
              (cause) => new VmCommandError({ threadId: vm.threadId, operation: "openPty", cause }),
            ),
          );
        pty.onExit(() => {
          runFork(released);
        });
        return pty;
      });
      return yield* opened.pipe(Effect.onError(() => released));
    }, provideHost),
    copyIn: Effect.fn("VmRuntime.copyIn")(function* (input: Parameters<VmHandle["copyIn"]>[0]) {
      const data =
        "data" in input
          ? Stream.make(input.data)
          : fs
              .stream(input.hostPath)
              .pipe(
                Stream.mapError(
                  (cause) =>
                    new VmCommandError({ threadId: vm.threadId, operation: "copyIn", cause }),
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
          threadId: vm.threadId,
          operation: "copyIn",
          exitCode: result.exitCode,
        });
      }
    }, provideHost),
    copyInDirectory: Effect.fn("VmRuntime.copyInDirectory")(function* (
      input: Parameters<VmHandle["copyInDirectory"]>[0],
    ) {
      const failed = (exitCode?: number, cause?: unknown) =>
        new VmCommandError({ threadId: vm.threadId, operation: "copyIn", exitCode, cause });
      yield* Effect.scoped(
        Effect.gen(function* () {
          // Host tar archives links as links, so nothing outside `hostPath` reaches the guest.
          const archive = yield* spawner
            .spawn(
              ChildProcess.make("tar", ["--format=pax", "-C", input.hostPath, "-cf", "-", "."], {
                env: { PATH: environment.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
                extendEnv: false,
                stdin: "ignore",
              }),
            )
            .pipe(Effect.mapError((cause) => failed(undefined, cause)));
          const result = yield* runGuest(
            entry,
            vm,
            {
              command: [
                "/bin/sh",
                "-c",
                'set -e; mkdir -p -- "$1"; exec tar -x -f - -C "$1" --no-same-owner',
                "sh",
                input.guestPath,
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
        }),
      );
    }, provideHost),
    pull: Effect.fn("VmRuntime.pull")(function* (input: Parameters<VmHandle["pull"]>[0]) {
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
            return yield* new VmPullError({ threadId: vm.threadId, reason: archiveError.reason });
          }
          const exitCode = yield* child.exitCode;
          if (exitCode === GUEST_PATH_MISSING) {
            return yield* new VmPullError({ threadId: vm.threadId, reason: "guest-path-missing" });
          }
          // tar exits 1 when a file changed while it was read, as transcripts do mid-turn.
          if (exitCode !== 0 && exitCode !== 1) {
            return yield* new VmCommandError({
              threadId: vm.threadId,
              operation: "pull",
              exitCode,
            });
          }
          if (Exit.isSuccess(extracted)) return extracted.value;
          return yield* isGuestArchiveError(archiveError)
            ? new VmPullError({ threadId: vm.threadId, reason: archiveError.reason })
            : new VmCommandError({
                threadId: vm.threadId,
                operation: "pull",
                cause: Cause.squash(extracted.cause),
              });
        }),
      );
    }, provideHost),
  });

  const ensure = Effect.fn("VmRuntime.ensure")(function* (threadId: ThreadId) {
    yield* Effect.annotateCurrentSpan({ threadId });
    const entry = entryFor(threadId);
    return yield* withLock(
      entry,
      Effect.gen(function* () {
        if (entry.vm !== undefined && !entry.vm.stopping) {
          return makeHandle(entry, entry.vm, false);
        }
        // A start now would take the snapshot the server stop is about to write or just wrote.
        if (shutdownDeadline !== undefined) {
          return yield* new VmBootError({
            threadId,
            stage: "start",
            detail: "The server is stopping.",
          });
        }
        const settings = yield* config.settings;
        const probe = yield* probeHost({
          settings,
          baseDir: config.baseDir,
          kvmDevice: KVM_DEVICE,
          searchPath: environment.PATH,
        });
        if (!probe.availability.available || !("files" in probe)) {
          return yield* new VmUnavailableError({
            reason: probe.availability.reason ?? "unsupported-platform",
            detail: probe.availability.detail,
          });
        }
        entry.transition = "starting";
        entry.failure = undefined;
        yield* publish(threadId);
        // The image a rebuild replaces lands under the same paths, so the probe's files stay valid.
        const waitForImage = Effect.gen(function* () {
          const wait = yield* imageGate;
          if (wait === undefined) return;
          entry.waitingFor = "image";
          yield* publish(threadId);
          yield* wait.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                entry.waitingFor = undefined;
              }),
            ),
          );
        }).pipe(
          Effect.mapError(
            (cause) => new VmBootError({ threadId, stage: "start", cause, detail: cause.message }),
          ),
        );
        const booted = yield* waitForImage.pipe(
          Effect.andThen(boot(entry, probe.files, probe.tools, settings)),
          Effect.tap(({ vm }) =>
            Effect.sync(() => {
              entry.vm = vm;
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              entry.failure = {
                stage: error._tag === "VmInUseError" ? "in-use" : error.stage,
                message: error.message,
              };
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              entry.transition = undefined;
              return publish(threadId);
            }),
          ),
        );
        yield* scheduleIdleStop(entry, booted.vm);
        return makeHandle(entry, booted.vm, booted.createdDisk);
      }),
    );
  }, provideHost);

  const stop = Effect.fn("VmRuntime.stop")(function* (threadId: ThreadId) {
    yield* Effect.annotateCurrentSpan({ threadId });
    const entry = entryFor(threadId);
    yield* withLock(
      entry,
      Effect.gen(function* () {
        if (entry.vm !== undefined) yield* stopVm(entry, entry.vm);
        // A stop ends everything the agent started, hibernated or not.
        yield* discardHibernation(pathsFor(threadId)).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not discard a hibernated VM", { threadId, cause }),
          ),
        );
        yield* publish(threadId);
      }),
    );
  }, provideHost);

  const deleteVm = Effect.fn("VmRuntime.delete")(function* (threadId: ThreadId) {
    yield* Effect.annotateCurrentSpan({ threadId });
    const entry = entryFor(threadId);
    yield* withLock(
      entry,
      Effect.gen(function* () {
        if (entry.vm !== undefined) yield* stopVm(entry, entry.vm);
        const paths = pathsFor(threadId);
        // The disk before its layer link, which must outlive it.
        yield* fs.remove(paths.dataDisk, { force: true }).pipe(
          Effect.andThen(fs.remove(paths.directory, { recursive: true, force: true })),
          Effect.mapError((cause) => new VmDeleteError({ threadId, cause })),
        );
        entry.failure = undefined;
        yield* publish(threadId);
      }),
    );
    // Outside the thread's lock: it waits for any build of the same project.
    yield* layers.sweep;
  }, provideHost);

  const state = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.make(threadId),
          Stream.fromSubscription(subscription).pipe(Stream.filter((id) => id === threadId)),
        ).pipe(
          Stream.mapEffect(deriveState),
          Stream.changesWith(
            (left, right) =>
              left.status === right.status &&
              left.waitingFor === right.waitingFor &&
              left.hibernated === right.hibernated &&
              left.failure?.message === right.failure?.message,
          ),
        );
      }),
    );

  const availabilityOf = (settings: VmSettings) =>
    probeHost({
      settings,
      baseDir: config.baseDir,
      kvmDevice: KVM_DEVICE,
      searchPath: environment.PATH,
    }).pipe(Effect.map((probe) => probe.availability));

  // Every running VM hibernates, in use or not, by a deadline set at the first stop; a second
  // stop only takes VMs whose boot finished since. One another stop is already ending is left to
  // it, one still booting stops with its scope, and one not hibernated in time is killed, its
  // unfinished snapshot dropped with it.
  const stopAll = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    shutdownDeadline ??= startedAt + Duration.toMillis(config.shutdownLimit ?? SHUTDOWN_LIMIT);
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
  const onShutdownSignal = () => {
    signalStop ??= runFork(Effect.suspend(() => stopAll));
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", onShutdownSignal);
      process.on("SIGTERM", onShutdownSignal);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", onShutdownSignal);
        process.off("SIGTERM", onShutdownSignal);
      }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() =>
      signalStop === undefined ? stopAll : Fiber.await(signalStop).pipe(Effect.andThen(stopAll)),
    ),
  );

  yield* expireHibernations;
  yield* Effect.sleep(HIBERNATION_EXPIRY_SWEEP).pipe(
    Effect.andThen(expireHibernations),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  return {
    availability: config.settings.pipe(Effect.flatMap(availabilityOf), provideHost),
    ensure,
    stop,
    delete: deleteVm,
    state,
  };
});

export const layer = Layer.effect(VmRuntime, make);
