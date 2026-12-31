/**
 * For `vm:prove` and `vm:prove:codex`: kills a thread's VM while its new disk still gets the
 * agent's history back, then lets the next message make it again.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { vmUnitName } from "@t3tools/vm-firecracker/process-records";
import { shortHash, vmMirrorDirectory } from "@t3tools/vm-firecracker/runtime";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { readVmRecords, type T3Client } from "../vm-prove.ts";

/** More than a VM receives in `CUT_AFTER`. */
const BULK_BYTES = 16 * 1024 ** 3;
/** Past the guest's journal commits, every 5 s: what arrived first is on its disk by then. */
const CUT_AFTER = "9 seconds";

export class VmProveCutError extends Schema.TaggedError<VmProveCutError>()("VmProveCutError", {
  problem: Schema.Literals(["no-restore", "no-vm"]),
}) {
  override get message(): string {
    return this.problem === "no-vm"
      ? "The VM that gets its history back has no running unit."
      : "The next message didn't make the VM get its history back.";
  }
}

export const cutRestore = Effect.fn("vmProve.cutRestore")(function* <E, R>(input: {
  readonly client: T3Client;
  readonly base: string;
  readonly threadId: ThreadId;
  /** The agent's transcripts in the VM's mirror. */
  readonly folder: string;
  /** Sends a message and gives its run's status. */
  readonly send: Effect.Effect<string, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const units = yield* SystemdUnits.SystemdUnits;
  const vmId = VmId.make(input.threadId);
  const folder = path.join(vmMirrorDirectory(path, input.base, vmId), input.folder);
  const sizes = Effect.gen(function* () {
    const names = yield* fs.readDirectory(folder, { recursive: true });
    const transcripts = names.filter((name) => name.endsWith(".jsonl")).toSorted();
    return yield* Effect.forEach(transcripts, (name) =>
      fs
        .stat(path.join(folder, name))
        .pipe(Effect.map(({ size }) => [name, Number(size)] as const)),
    );
  }).pipe(Effect.map((entries) => new Map(entries)));
  const restoring = Effect.gen(function* () {
    for (const pid of yield* fs.readDirectory("/proc")) {
      if (!/^\d+$/u.test(pid)) continue;
      const command = yield* fs
        .readFileString(`/proc/${pid}/cmdline`)
        .pipe(Effect.orElseSucceed(() => ""));
      if (command.startsWith("tar\0") && command.includes(`\0${folder}\0`)) return pid;
    }
    return yield* new VmProveCutError({ problem: "no-restore" });
  });

  yield* input.client["threads.deleteVm"]({ threadId: input.threadId });
  const before = yield* sizes;
  // Made first, so that on file systems which list in that order it comes before the transcripts.
  const bulk = path.join(folder, "vm-prove-bulk");
  const moved = `${folder}.moved`;
  yield* fs.rename(folder, moved);
  yield* fs.makeDirectory(folder);
  yield* fs.writeFileString(bulk, "");
  yield* fs.truncate(bulk, BULK_BYTES);
  for (const name of yield* fs.readDirectory(moved)) {
    yield* fs.rename(path.join(moved, name), path.join(folder, name));
  }
  yield* fs.remove(moved, { recursive: true });
  const sending = yield* Effect.forkChild(input.send);
  yield* restoring.pipe(Effect.retry({ times: 1200, schedule: Schedule.spaced("50 millis") }));
  yield* Effect.sleep(CUT_AFTER);
  const record = (yield* readVmRecords(input.base)).find(
    ({ stateDir, unit }) => unit === vmUnitName(shortHash(`${stateDir}\0${vmId}`)),
  );
  const pid = record === undefined ? 0 : ((yield* units.read(record.unit))?.mainPid ?? 0);
  if (pid <= 1) return yield* new VmProveCutError({ problem: "no-vm" });
  // Still at it, so what follows happens in the middle of the copy.
  const read = yield* fs.readFileString(`/proc/${yield* restoring}/io`);
  process.kill(pid, "SIGKILL");
  yield* fs.remove(bulk);
  const cut = yield* Fiber.join(sending);
  const kept = yield* sizes;
  const status = yield* input.send;
  const after = yield* sizes;
  const whole = (transcripts: typeof before) =>
    [...before].every(([name, size]) => (transcripts.get(name) ?? 0) >= size);
  // A session that lost its history starts another transcript.
  const goesOn =
    after.size === before.size && [...before].some(([name, size]) => after.get(name)! > size);
  const megabytes = (bytes: number) => Math.round(bytes / 1024 ** 2);
  return {
    // The server can make the VM anew within the same run.
    ok: before.size > 0 && whole(kept) && status === "completed" && whole(after) && goesOn,
    detail: `killed after ${megabytes(Number(/^rchar: (\d+)$/mu.exec(read)?.[1]))} of ${megabytes(BULK_BYTES)} MB; that run: ${cut}; the host's ${before.size} transcripts: ${whole(kept) ? "whole" : "not whole"} then, ${whole(after) ? "whole" : "not whole"} after the next one, which ${status} and ${goesOn ? "goes on in one of them" : `leaves ${after.size}`}`,
  };
});
