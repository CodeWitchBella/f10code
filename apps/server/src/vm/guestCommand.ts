/**
 * One short command in a VM thread's guest, with its output bounded: the guest decides what it
 * prints, so the host never buffers more than it asked for.
 */
import type { VmError, VmHandle } from "@t3tools/vm-firecracker/runtime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

const STDERR_BYTES = 16 * 1024;

export interface GuestCommandResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
  /** Stdout passed `maxOutputBytes`; the command was stopped and `stdout` holds the first bytes. */
  readonly truncated: boolean;
}

const concat = (chunks: ReadonlyArray<Uint8Array>, size: number) => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

export const decodeGuestText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** None when the command outlived `timeout`; closing its scope then ended it. */
export const runGuestCommand = Effect.fn("runGuestCommand")(function* (
  handle: VmHandle,
  input: {
    readonly command: ReadonlyArray<string>;
    /** A guest folder; `/workspace` without one. */
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly maxOutputBytes: number;
    readonly timeout: Duration.Duration;
  },
): Effect.fn.Return<Option.Option<GuestCommandResult>, VmError> {
  return yield* Effect.gen(function* () {
    const child = yield* handle.spawn({
      command: input.command,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
    const stderr = yield* child.stderr.pipe(
      Stream.runFold(
        () => [] as Uint8Array[],
        (chunks, chunk) => {
          const size = chunks.reduce((total, kept) => total + kept.length, 0);
          if (size < STDERR_BYTES) chunks.push(chunk.subarray(0, STDERR_BYTES - size));
          return chunks;
        },
      ),
      Effect.forkScoped,
    );
    const stdout: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    yield* Stream.runForEachWhile(child.stdout, (chunk) =>
      Effect.sync(() => {
        const room = input.maxOutputBytes - size;
        if (chunk.length > room) {
          stdout.push(chunk.subarray(0, room));
          size = input.maxOutputBytes;
          truncated = true;
          return false;
        }
        stdout.push(chunk);
        size += chunk.length;
        return true;
      }),
    );
    // Closing the scope ends a command stopped mid-output.
    if (truncated) {
      return { exitCode: -1, stdout: concat(stdout, size), stderr: "", truncated };
    }
    const exitCode = yield* child.exitCode;
    const stderrChunks = yield* Fiber.join(stderr);
    return {
      exitCode,
      stdout: concat(stdout, size),
      stderr: decodeGuestText(
        concat(
          stderrChunks,
          stderrChunks.reduce((total, chunk) => total + chunk.length, 0),
        ),
      ),
      truncated,
    } satisfies GuestCommandResult;
  }).pipe(Effect.scoped, Effect.timeoutOption(input.timeout));
});
