/**
 * An in-memory `VmRuntime` for server tests: it records every call, keeps each
 * thread's VM state and guest files, and hands every spawned process to the test,
 * which drives its stdio and exit.
 */
import type { ThreadId, VmAvailability, VmState } from "@t3tools/contracts";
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
  VmCommandError,
  VmNotRunningError,
  VmRuntime,
  type VmCommand,
  type VmError,
  type VmExecResult,
  type VmHandle,
  type VmSignal,
} from "./VmRuntime.ts";

export type FakeVmCall =
  | { readonly type: "ensure" | "stop" | "delete"; readonly threadId: ThreadId }
  | ({
      readonly type: "spawn";
      readonly threadId: ThreadId;
      /** From `spawnPersistent`. */
      readonly persistent?: true;
    } & VmCommand)
  /** A persistent process's owner went idle. */
  | { readonly type: "idle"; readonly threadId: ThreadId }
  | ({
      readonly type: "exec";
      readonly threadId: ThreadId;
      readonly stdin?: string | Uint8Array;
    } & VmCommand)
  | {
      readonly type: "openPty";
      readonly threadId: ThreadId;
      readonly cols: number;
      readonly rows: number;
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
    }
  | { readonly type: "copyIn"; readonly threadId: ThreadId; readonly guestPath: string }
  | {
      readonly type: "copyInDirectory";
      readonly threadId: ThreadId;
      readonly hostPath: string;
      readonly guestPath: string;
    }
  | {
      readonly type: "pull";
      readonly threadId: ThreadId;
      readonly guestPath: string;
      readonly hostPath: string;
    };

/** A spawned guest process, driven by the test. */
export interface FakeVmProcess extends VmCommand {
  readonly threadId: ThreadId;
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
  readonly threadId: ThreadId;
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
    readonly guestFiles: (threadId: ThreadId) => Map<string, Uint8Array>;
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
    readonly ensureError?: (threadId: ThreadId) => VmError | undefined;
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
      const stateChanges = yield* PubSub.unbounded<ThreadId>();
      const states = new Map<ThreadId, "stopped" | "running">();
      const deleted = new Set<ThreadId>();
      const files = new Map<ThreadId, Map<string, Uint8Array>>();
      const ptys: FakeVmPty[] = [];

      const record = (call: FakeVmCall) => Ref.update(calls, (all) => [...all, call]);
      const guestFiles = (threadId: ThreadId) => {
        let threadFiles = files.get(threadId);
        if (threadFiles === undefined) {
          threadFiles = new Map();
          files.set(threadId, threadFiles);
        }
        return threadFiles;
      };
      const stateOf = (threadId: ThreadId): VmState => {
        const status = states.get(threadId);
        if (status !== undefined) return { status };
        return deleted.has(threadId) ? { status: "absent", deleted: true } : { status: "absent" };
      };
      const setState = (threadId: ThreadId, state: "stopped" | "running" | undefined) =>
        Effect.suspend(() => {
          if (state === undefined) states.delete(threadId);
          else states.set(threadId, state);
          return PubSub.publish(stateChanges, threadId);
        });
      const running = (threadId: ThreadId) =>
        states.get(threadId) === "running"
          ? Effect.void
          : Effect.fail(new VmNotRunningError({ threadId }));

      const spawn = Effect.fnUntraced(function* (
        threadId: ThreadId,
        input: VmCommand,
        persistent?: true,
      ) {
        yield* running(threadId);
        yield* record({
          type: "spawn",
          threadId,
          ...input,
          ...(persistent === undefined ? {} : { persistent }),
        });
        const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const stderr = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exited = yield* Deferred.make<number>();
        const killed = yield* Deferred.make<VmSignal>();
        const exit = (code: number) =>
          Effect.all([Queue.end(stdout), Queue.end(stderr), Deferred.succeed(exited, code)], {
            discard: true,
          });
        yield* Queue.offer(spawned, {
          threadId,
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
            yield* running(threadId);
            return !(yield* Deferred.isDone(exited));
          }).pipe(
            Effect.mapError((cause) => new VmCommandError({ threadId, operation: "spawn", cause })),
          ),
          idle: record({ type: "idle", threadId }),
        };
      });

      const openPty = Effect.fnUntraced(function* (
        threadId: ThreadId,
        input: Parameters<VmHandle["openPty"]>[0],
      ) {
        yield* running(threadId);
        yield* record({ type: "openPty", threadId, ...input });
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
          threadId,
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

      const handle = (threadId: ThreadId, createdDisk: boolean): VmHandle => ({
        threadId,
        createdDisk,
        spawn: (input) => spawn(threadId, input),
        spawnPersistent: (input) => spawn(threadId, input, true),
        exec: Effect.fnUntraced(function* (input: Parameters<VmHandle["exec"]>[0]) {
          yield* running(threadId);
          const call = { type: "exec" as const, threadId, ...input };
          yield* record(call);
          return options.exec?.(call) ?? { exitCode: 0, stdout: "", stderr: "" };
        }),
        openPty: (input) => openPty(threadId, input),
        copyIn: Effect.fnUntraced(function* (input: Parameters<VmHandle["copyIn"]>[0]) {
          yield* running(threadId);
          yield* record({ type: "copyIn", threadId, guestPath: input.guestPath });
          const data =
            "data" in input
              ? input.data
              : yield* fs
                  .readFile(input.hostPath)
                  .pipe(
                    Effect.mapError(
                      (cause) => new VmCommandError({ threadId, operation: "copyIn", cause }),
                    ),
                  );
          guestFiles(threadId).set(input.guestPath, data);
        }),
        copyInDirectory: Effect.fnUntraced(function* (
          input: Parameters<VmHandle["copyInDirectory"]>[0],
        ) {
          yield* running(threadId);
          yield* record({ type: "copyInDirectory", threadId, ...input });
          yield* Effect.gen(function* () {
            for (const name of yield* fs.readDirectory(input.hostPath, { recursive: true })) {
              const source = path.join(input.hostPath, name);
              if ((yield* fs.stat(source)).type !== "File") continue;
              guestFiles(threadId).set(
                path.join(input.guestPath, name),
                yield* fs.readFile(source),
              );
            }
          }).pipe(
            Effect.mapError(
              (cause) => new VmCommandError({ threadId, operation: "copyIn", cause }),
            ),
          );
        }),
        pull: Effect.fnUntraced(function* (input: Parameters<VmHandle["pull"]>[0]) {
          yield* running(threadId);
          yield* record({ type: "pull", threadId, ...input });
          const prefix = `${input.guestPath.replace(/\/+$/u, "")}/`;
          const entries = Array.from(guestFiles(threadId)).filter(([file]) =>
            file.startsWith(prefix),
          );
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
            Effect.mapError((cause) => new VmCommandError({ threadId, operation: "pull", cause })),
          );
          return Option.some({
            files: entries.length,
            bytes: entries.reduce((total, [, data]) => total + data.length, 0),
          });
        }),
      });

      const runtime = {
        availability: Ref.get(availability),
        removeSetup: VmRuntime.defaultValue().removeSetup,
        ensure: Effect.fnUntraced(function* (threadId: ThreadId) {
          yield* record({ type: "ensure", threadId });
          const failure = options.ensureError?.(threadId);
          if (failure !== undefined) return yield* failure;
          const createdDisk = !states.has(threadId);
          if (states.get(threadId) !== "running") yield* setState(threadId, "running");
          return handle(threadId, createdDisk);
        }),
        stop: (threadId: ThreadId) =>
          record({ type: "stop", threadId }).pipe(
            Effect.andThen(states.has(threadId) ? setState(threadId, "stopped") : Effect.void),
          ),
        delete: (threadId: ThreadId, deleteOptions?: { readonly forget?: true }) =>
          record({ type: "delete", threadId }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                files.delete(threadId);
                if (deleteOptions?.forget === true) deleted.delete(threadId);
                else if (states.has(threadId)) deleted.add(threadId);
              }).pipe(Effect.andThen(setState(threadId, undefined))),
            ),
          ),
        state: (threadId: ThreadId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(stateChanges);
              return Stream.concat(
                Stream.make(stateOf(threadId)),
                Stream.fromSubscription(subscription).pipe(
                  Stream.filter((id) => id === threadId),
                  Stream.map(() => stateOf(threadId)),
                ),
              ).pipe(Stream.changesWith((left, right) => left.status === right.status));
            }),
          ),
        setupRemakes: Stream.empty,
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
