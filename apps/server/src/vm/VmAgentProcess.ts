/** An agent's program in a guest, as the clients of its protocol take a process of the host. */
import type { VmCommandError, VmPersistentProcess } from "@t3tools/vm-firecracker/runtime";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const processError = (cause: VmCommandError) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "VmAgentProcess",
    method: cause.operation,
    description: cause.message,
    cause,
  });

/**
 * What may wait for a guest that is slow to read, well above any prompt. The clients answer every
 * request a guest makes, so one that never read its answers would fill the server's memory.
 */
const MAX_WAITING_INPUT_BYTES = 16 * 1024 * 1024;
/** The longest message a guest may send. The clients hold each until its line ends. */
const MAX_OUTPUT_LINE_BYTES = 32 * 1024 * 1024;

const endedByLimit = (description: string) =>
  PlatformError.systemError({
    _tag: "InvalidData",
    module: "VmAgentProcess",
    method: "limit",
    description,
  });

/**
 * `agent`'s process, ended once it passes either limit. The host knows no process id for it. `send`
 * and `end` are what its `stdin` does, for messages from elsewhere.
 */
export const makeVmAgentProcess = Effect.fn("VmAgentProcess.make")(function* (
  process: VmPersistentProcess,
  agent: string,
) {
  const waiting = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const broken = yield* Deferred.make<never, PlatformError.PlatformError>();
  let waitingBytes = 0;
  yield* Stream.fromQueue(waiting).pipe(
    Stream.mapEffect((chunk) =>
      Effect.sync(() => {
        waitingBytes -= chunk.length;
        return chunk;
      }),
    ),
    Stream.run(process.stdin.pipe(Sink.mapError(processError))),
    Effect.catch((cause) => Deferred.fail(broken, cause)),
    Effect.forkScoped,
  );
  const send = (chunk: Uint8Array) => {
    if (waitingBytes > 0 && waitingBytes + chunk.length > MAX_WAITING_INPUT_BYTES) {
      return Queue.shutdown(waiting).pipe(
        Effect.andThen(
          Deferred.fail(broken, endedByLimit(`${agent} in this VM stopped reading what it gets.`)),
        ),
        Effect.asVoid,
      );
    }
    waitingBytes += chunk.length;
    return Effect.asVoid(Queue.offer(waiting, chunk));
  };
  const end = Effect.asVoid(Queue.end(waiting));
  let lineBytes = 0;
  const exitCode = process.exitCode.pipe(
    Effect.map(ChildProcessSpawner.ExitCode),
    Effect.mapError(processError),
    // One that is ended here may never exit.
    Effect.raceFirst(Deferred.await(broken)),
  );
  const stdout = process.stdout.pipe(
    Stream.mapError(processError),
    Stream.mapEffect((chunk) => {
      const newline = chunk.lastIndexOf(0x0a);
      lineBytes = newline === -1 ? lineBytes + chunk.length : chunk.length - newline - 1;
      return lineBytes > MAX_OUTPUT_LINE_BYTES
        ? Effect.fail(endedByLimit(`${agent} in this VM sent a message that is too long.`))
        : Effect.succeed(chunk);
    }),
    Stream.interruptWhen(Deferred.await(broken)),
  );
  return {
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code }) as const),
    kill: () => process.kill().pipe(Effect.mapError(processError)),
    stdin: Sink.forEach(send).pipe(Sink.mapEffect(() => end)),
    stdout,
    stderr: process.stderr.pipe(Stream.mapError(processError)),
    send,
    end,
  };
});
type VmAgentProcess = Omit<
  Effect.Success<ReturnType<typeof makeVmAgentProcess>>,
  "send" | "end" | "stdin"
> &
  Pick<ChildProcessSpawner.ChildProcessHandle, "stdin">;

export const vmAgentHandle = (process: VmAgentProcess) =>
  ChildProcessSpawner.makeHandle({
    ...process,
    pid: ChildProcessSpawner.ProcessId(0),
    isRunning: Effect.succeed(true),
    all: Stream.merge(process.stdout, process.stderr),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
