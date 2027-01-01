/**
 * An in-memory `VmRuntime` for server tests: it records every call, keeps each
 * thread's VM state and guest files, and hands every spawned process to the test,
 * which drives its stdio and exit.
 */
import type { VmId, VmAvailability, VmState } from "@t3tools/contracts/vm";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import {
  loginVmId,
  VmCommandError,
  VmNotRunningError,
  VmRuntime,
  type VmCommand,
  type VmEnsureOptions,
  type VmError,
  type VmExecResult,
  type VmHandle,
  type VmSignal,
} from "./VmRuntime.ts";

export type FakeVmCall =
  | { readonly type: "ensure" | "stop" | "delete"; readonly vmId: VmId }
  | ({
      readonly type: "spawn";
      readonly vmId: VmId;
      /** From `spawnPersistent`. */
      readonly persistent?: true;
    } & VmCommand)
  /** A persistent process's owner went idle. */
  | { readonly type: "idle"; readonly vmId: VmId }
  | ({
      readonly type: "exec";
      readonly vmId: VmId;
      readonly stdin?: string | Uint8Array;
    } & VmCommand)
  | {
      readonly type: "openPty";
      readonly vmId: VmId;
      readonly command?: ReadonlyArray<string>;
      readonly cols: number;
      readonly rows: number;
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
    }
  | { readonly type: "copyIn"; readonly vmId: VmId; readonly guestPath: string }
  | {
      readonly type: "copyInDirectory";
      readonly vmId: VmId;
      readonly hostPath: string;
      readonly guestPath: string;
      readonly files?: ReadonlyArray<string>;
    }
  | {
      readonly type: "pull";
      readonly vmId: VmId;
      readonly guestPath: string;
      readonly hostPath: string;
    };

/** A spawned guest process, driven by the test. */
export interface FakeVmProcess extends VmCommand {
  readonly vmId: VmId;
  /** What the caller wrote; ends when the caller closes stdin. */
  readonly stdin: Stream.Stream<Uint8Array>;
  readonly writeStdout: (chunk: string | Uint8Array) => Effect.Effect<void>;
  readonly writeStderr: (chunk: string | Uint8Array) => Effect.Effect<void>;
  /** Ends stdout and stderr and settles `exitCode`. */
  readonly exit: (code: number) => Effect.Effect<void>;
  /** The first signal the caller sent, or `SIGKILL` when it closed the process scope first. */
  readonly killed: Effect.Effect<VmSignal>;
}

/** A guest PTY, driven by the test. */
export interface FakeVmPty {
  readonly vmId: VmId;
  readonly process: PtyAdapter.PtyProcess;
  readonly written: ReadonlyArray<string>;
  readonly size: { readonly cols: number; readonly rows: number };
  readonly emit: (data: string) => void;
  readonly exit: (exitCode: number) => void;
  /** Whether the guest shell runs a command. */
  busy: boolean;
}

export class FakeVmRuntime extends Context.Service<
  FakeVmRuntime,
  {
    readonly calls: Effect.Effect<ReadonlyArray<FakeVmCall>>;
    /** Every spawned process, in order. */
    readonly spawned: Queue.Dequeue<FakeVmProcess>;
    readonly ptys: ReadonlyArray<FakeVmPty>;
    /** A thread's guest files by absolute guest path; tests may seed them. */
    readonly guestFiles: (vmId: VmId) => Map<string, Uint8Array>;
    readonly setAvailability: (availability: VmAvailability) => Effect.Effect<void>;
  }
>()("@t3tools/vm-firecracker/VmRuntimeFake/FakeVmRuntime") {}

const encoder = new TextEncoder();
const bytes = (chunk: string | Uint8Array) =>
  typeof chunk === "string" ? encoder.encode(chunk) : chunk;

export const layer = (
  options: {
    readonly availability?: VmAvailability;
    /** Fails `ensure` for a thread, e.g. to test a boot failure. */
    readonly ensureError?: (vmId: VmId) => VmError | undefined;
    /** Answers `exec`; by default every command succeeds with no output. */
    readonly exec?: (call: Extract<FakeVmCall, { type: "exec" }>) => VmExecResult;
  } = {},
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const calls = yield* Ref.make<ReadonlyArray<FakeVmCall>>([]);
      const spawned = yield* Queue.unbounded<FakeVmProcess>();
      const availability = yield* Ref.make<VmAvailability>(
        options.availability ?? { available: true },
      );
      const stateChanges = yield* PubSub.unbounded<VmId>();
      const states = new Map<VmId, "stopped" | "running">();
      const deleted = new Set<VmId>();
      const files = new Map<VmId, Map<string, Uint8Array>>();
      const ptys: FakeVmPty[] = [];

      const record = (call: FakeVmCall) => Ref.update(calls, (all) => [...all, call]);
      const guestFiles = (vmId: VmId) => {
        let threadFiles = files.get(vmId);
        if (threadFiles === undefined) {
          threadFiles = new Map();
          files.set(vmId, threadFiles);
        }
        return threadFiles;
      };
      const stateOf = (vmId: VmId): VmState => {
        const status = states.get(vmId);
        if (status !== undefined) return { status };
        return deleted.has(vmId) ? { status: "absent", deleted: true } : { status: "absent" };
      };
      const setState = (vmId: VmId, state: "stopped" | "running" | undefined) =>
        Effect.suspend(() => {
          if (state === undefined) states.delete(vmId);
          else states.set(vmId, state);
          return PubSub.publish(stateChanges, vmId);
        });
      const running = (vmId: VmId) =>
        states.get(vmId) === "running" ? Effect.void : Effect.fail(new VmNotRunningError({ vmId }));

      const spawn = Effect.fnUntraced(function* (vmId: VmId, input: VmCommand, persistent?: true) {
        yield* running(vmId);
        yield* record({
          type: "spawn",
          vmId,
          ...input,
          ...(persistent === undefined ? {} : { persistent }),
        });
        // Like a pipe, it fills up when the test doesn't read it.
        const stdin = yield* Queue.bounded<Uint8Array, Cause.Done>(64);
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const stderr = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exited = yield* Deferred.make<number>();
        const killed = yield* Deferred.make<VmSignal>();
        const exit = (code: number) =>
          Effect.all([Queue.end(stdout), Queue.end(stderr), Deferred.succeed(exited, code)], {
            discard: true,
          });
        yield* Queue.offer(spawned, {
          vmId,
          ...input,
          stdin: Stream.fromQueue(stdin),
          writeStdout: (chunk) => Queue.offer(stdout, bytes(chunk)).pipe(Effect.asVoid),
          writeStderr: (chunk) => Queue.offer(stderr, bytes(chunk)).pipe(Effect.asVoid),
          exit,
          killed: Deferred.await(killed),
        });
        yield* Effect.addFinalizer(() =>
          Deferred.isDone(exited).pipe(
            Effect.flatMap((done) =>
              done
                ? Effect.void
                : Deferred.succeed(killed, "SIGKILL").pipe(Effect.andThen(exit(255))),
            ),
          ),
        );
        return {
          stdin: Sink.fromQueue(stdin),
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.fromQueue(stderr),
          exitCode: Deferred.await(exited),
          exit: Deferred.await(exited).pipe(Effect.map((code) => ({ code, signal: undefined }))),
          kill: (signal: VmSignal = "SIGTERM") =>
            Deferred.succeed(killed, signal).pipe(Effect.asVoid),
          // A persistent process the test ended reads as lost.
          wake: Effect.gen(function* () {
            yield* running(vmId);
            return !(yield* Deferred.isDone(exited));
          }).pipe(
            Effect.mapError((cause) => new VmCommandError({ vmId, operation: "spawn", cause })),
          ),
          pid: Effect.undefined,
          stillRuns: Effect.map(Deferred.isDone(exited), (ended) => !ended),
          idle: record({ type: "idle", vmId }),
        };
      });

      const openPty = Effect.fnUntraced(function* (
        vmId: VmId,
        input: Parameters<VmHandle["openPty"]>[0],
      ) {
        yield* running(vmId);
        yield* record({ type: "openPty", vmId, ...input });
        const written: string[] = [];
        const dataListeners = new Set<(data: string) => void>();
        const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
        const size = { cols: input.cols, rows: input.rows };
        const exit = (exitCode: number) => {
          for (const listener of exitListeners) listener({ exitCode, signal: null });
          exitListeners.clear();
        };
        const process: PtyAdapter.PtyProcess = {
          pid: 0,
          hasRunningSubprocess: Effect.sync(() => fakePty.busy),
          write: (data) => {
            written.push(typeof data === "string" ? data : data.toString("latin1"));
          },
          resize: (cols, rows) => {
            size.cols = cols;
            size.rows = rows;
          },
          kill: () => exit(129),
          onData: (listener) => {
            dataListeners.add(listener);
            return () => dataListeners.delete(listener);
          },
          onExit: (listener) => {
            exitListeners.add(listener);
            return () => exitListeners.delete(listener);
          },
        };
        const fakePty: FakeVmPty = {
          vmId,
          process,
          written,
          size,
          emit: (data) => {
            for (const listener of dataListeners) listener(data);
          },
          exit,
          busy: false,
        };
        ptys.push(fakePty);
        return process;
      });

      const handle = (vmId: VmId, createdDisk: boolean): VmHandle => ({
        vmId,
        createdDisk,
        spawn: (input) => spawn(vmId, input),
        spawnPersistent: (input) => spawn(vmId, input, true),
        exec: Effect.fnUntraced(function* (input: Parameters<VmHandle["exec"]>[0]) {
          yield* running(vmId);
          const call = { type: "exec" as const, vmId, ...input };
          yield* record(call);
          return options.exec?.(call) ?? { exitCode: 0, stdout: "", stderr: "" };
        }),
        openPty: (input) => openPty(vmId, input),
        copyIn: Effect.fnUntraced(function* (input: Parameters<VmHandle["copyIn"]>[0]) {
          yield* running(vmId);
          yield* record({ type: "copyIn", vmId, guestPath: input.guestPath });
          const data =
            "data" in input
              ? input.data
              : yield* fs
                  .readFile(input.hostPath)
                  .pipe(
                    Effect.mapError(
                      (cause) => new VmCommandError({ vmId, operation: "copyIn", cause }),
                    ),
                  );
          guestFiles(vmId).set(input.guestPath, data);
        }),
        copyInDirectory: Effect.fnUntraced(function* (
          input: Parameters<VmHandle["copyInDirectory"]>[0],
        ) {
          yield* running(vmId);
          yield* record({ type: "copyInDirectory", vmId, ...input });
          yield* Effect.gen(function* () {
            for (const name of input.files ??
              (yield* fs.readDirectory(input.hostPath, { recursive: true }))) {
              const source = path.join(input.hostPath, name);
              if ((yield* fs.stat(source)).type !== "File") continue;
              guestFiles(vmId).set(path.join(input.guestPath, name), yield* fs.readFile(source));
            }
          }).pipe(
            Effect.mapError((cause) => new VmCommandError({ vmId, operation: "copyIn", cause })),
          );
        }),
        pull: Effect.fnUntraced(function* (input: Parameters<VmHandle["pull"]>[0]) {
          yield* running(vmId);
          yield* record({ type: "pull", vmId, ...input });
          const prefix = `${input.guestPath.replace(/\/+$/u, "")}/`;
          const entries = Array.from(guestFiles(vmId)).filter(([file]) => file.startsWith(prefix));
          // The fake's guest directories exist only through the files they hold.
          if (entries.length === 0) return Option.none();
          yield* Effect.gen(function* () {
            yield* fs.remove(input.hostPath, { recursive: true, force: true });
            yield* fs.makeDirectory(input.hostPath, { recursive: true });
            for (const [file, data] of entries) {
              const target = path.join(input.hostPath, file.slice(prefix.length));
              yield* fs.makeDirectory(path.dirname(target), { recursive: true });
              yield* fs.writeFile(target, data);
            }
          }).pipe(
            Effect.mapError((cause) => new VmCommandError({ vmId, operation: "pull", cause })),
          );
          return Option.some({
            files: entries.length,
            bytes: entries.reduce((total, [, data]) => total + data.length, 0),
          });
        }),
      });

      const ensure = Effect.fnUntraced(function* (vmId: VmId, ensureOptions?: VmEnsureOptions) {
        yield* record({ type: "ensure", vmId });
        const failure = options.ensureError?.(vmId);
        if (failure !== undefined) return yield* failure;
        const createdDisk = !states.has(vmId);
        if (
          (ensureOptions?.needs === "disk" && createdDisk) ||
          (ensureOptions?.needs === "memory" && states.get(vmId) !== "running")
        ) {
          return yield* new VmNotRunningError({ vmId });
        }
        if (states.get(vmId) !== "running") yield* setState(vmId, "running");
        return handle(vmId, createdDisk);
      });
      const deleteVm = (vmId: VmId, deleteOptions?: { readonly forget?: true }) =>
        record({ type: "delete", vmId }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              files.delete(vmId);
              if (deleteOptions?.forget === true) deleted.delete(vmId);
              else if (states.has(vmId)) deleted.add(vmId);
            }).pipe(Effect.andThen(setState(vmId, undefined))),
          ),
        );
      const runtime = {
        availability: Ref.get(availability),
        removeSetup: VmRuntime.defaultValue().removeSetup,
        ensure,
        loginVm: (instanceId: string) => ensure(loginVmId(instanceId)),
        peek: (vmId: VmId, input: VmCommand) =>
          Effect.sync(() =>
            states.get(vmId) === "running"
              ? options.exec?.({ type: "exec", vmId, ...input }).stdout
              : undefined,
          ),
        stop: (vmId: VmId) =>
          record({ type: "stop", vmId }).pipe(
            Effect.andThen(states.has(vmId) ? setState(vmId, "stopped") : Effect.void),
          ),
        hasLoginVm: (instanceId: string) => Effect.sync(() => states.has(loginVmId(instanceId))),
        deleteLoginVm: <A, E>(instanceId: string, save: Effect.Effect<A, E>) =>
          Effect.tap(save, deleteVm(loginVmId(instanceId), { forget: true })),
        delete: deleteVm,
        state: (vmId: VmId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(stateChanges);
              return Stream.concat(
                Stream.make(stateOf(vmId)),
                Stream.fromSubscription(subscription).pipe(
                  Stream.filter((id) => id === vmId),
                  Stream.map(() => stateOf(vmId)),
                ),
              ).pipe(Stream.changesWith((left, right) => left.status === right.status));
            }),
          ),
        setupRemakes: Stream.empty,
        freshStarts: Stream.empty,
      };

      return Context.make(VmRuntime, runtime).pipe(
        Context.add(FakeVmRuntime, {
          calls: Ref.get(calls),
          spawned,
          ptys,
          guestFiles,
          setAvailability: (next) => Ref.set(availability, next),
        }),
      );
    }),
  );
