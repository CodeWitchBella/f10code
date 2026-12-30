import type { VmId } from "@t3tools/contracts/vm";
import type { VmCommand, VmHandle } from "@t3tools/vm-firecracker/runtime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import type * as ProcessRunner from "../src/processRunner.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// The guest's workspace is a host folder here: the scripts run with the host's git.
export const hostGuest = (
  runner: ProcessRunner.ProcessRunner["Service"],
  vmId: VmId,
  workspace: string,
): VmHandle => {
  const unused = () => Effect.die("not used by these tests");
  return {
    vmId,
    createdDisk: false,
    spawn: Effect.fnUntraced(function* (input: VmCommand) {
      const [command = "", ...args] = input.command;
      const stdin = yield* Deferred.make<string>();
      let written = "";
      const result = yield* Effect.cached(
        Effect.gen(function* () {
          // Only these commands read stdin, and only they are given one.
          const text = args.includes("--stdin") ? yield* Deferred.await(stdin) : undefined;
          return yield* runner.run({
            command,
            args,
            cwd: workspace,
            env: { ...process.env, ...input.env },
            stdin: text,
          });
        }).pipe(Effect.orDie),
      );
      const exit = Effect.map(result, ({ code }) => Number(code ?? 255));
      return {
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            written += decoder.decode(chunk, { stream: true });
          }),
        ).pipe(Sink.mapEffect(() => Deferred.succeed(stdin, written).pipe(Effect.asVoid))),
        // Small chunks, so an output limit falls inside the stream.
        stdout: Stream.unwrap(
          Effect.map(result, (done) => {
            const stdout = encoder.encode(done.stdout);
            return Stream.fromIterable(
              Array.from({ length: Math.ceil(stdout.length / 64) }, (_, index) =>
                stdout.subarray(index * 64, (index + 1) * 64),
              ),
            );
          }),
        ),
        stderr: Stream.fromEffect(Effect.map(result, (done) => encoder.encode(done.stderr))),
        exitCode: exit,
        exit: Effect.map(exit, (code) => ({ code, signal: undefined })),
        kill: () => Effect.void,
      };
    }),
    spawnPersistent: unused,
    exec: unused,
    openPty: unused,
    copyIn: unused,
    copyInDirectory: unused,
    pull: unused,
  };
};
