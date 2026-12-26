import type { VmId } from "@t3tools/contracts";
import type { VmCommand, VmHandle } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import type * as ProcessRunner from "../src/processRunner.ts";

const encoder = new TextEncoder();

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
    spawn: (input: VmCommand) => {
      const [command = "", ...args] = input.command;
      return runner
        .run({ command, args, cwd: workspace, env: { ...process.env, ...input.env } })
        .pipe(
          Effect.orDie,
          Effect.map((result) => {
            const stdout = encoder.encode(result.stdout);
            return {
              stdin: Sink.drain,
              // Small chunks, so an output limit falls inside the stream.
              stdout: Stream.fromIterable(
                Array.from({ length: Math.ceil(stdout.length / 64) }, (_, index) =>
                  stdout.subarray(index * 64, (index + 1) * 64),
                ),
              ),
              stderr: Stream.make(encoder.encode(result.stderr)),
              exitCode: Effect.succeed(Number(result.code ?? 255)),
              exit: Effect.succeed({ code: Number(result.code ?? 255), signal: undefined }),
              kill: () => Effect.void,
            };
          }),
        );
    },
    spawnPersistent: unused,
    exec: unused,
    openPty: unused,
    copyIn: unused,
    copyInDirectory: unused,
    pull: unused,
  };
};
