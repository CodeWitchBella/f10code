/**
 * For `vm:prove` and `vm:prove:codex`: a VM that is killed while its new disk still gets the agent's
 * history back, and ones whose disk has no room for that.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { vmUnitName } from "@t3tools/vm-firecracker/process-records";
import { shortHash, VM_GUEST_HOME, vmMirrorDirectory } from "@t3tools/vm-firecracker/runtime";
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

interface RestoreInput<E, R> {
  readonly client: T3Client;
  readonly base: string;
  readonly threadId: ThreadId;
  /** The agent's transcripts in the VM's mirror. */
  readonly folder: string;
  /** Sends a message and gives its run's status, and the thread's last error. */
  readonly send: Effect.Effect<{ readonly status: string; readonly error: string }, E, R>;
}

type Sizes = ReadonlyMap<string, number>;

const transcriptSizes = Effect.fn("vmProve.transcriptSizes")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(folder, { recursive: true });
  const transcripts = names.filter((name) => name.endsWith(".jsonl")).toSorted();
  const entries = yield* Effect.forEach(transcripts, (name) =>
    fs.stat(path.join(folder, name)).pipe(Effect.map(({ size }) => [name, Number(size)] as const)),
  );
  return new Map(entries);
});

/** Whether all of `before` is still in `after`. */
const holds = (before: Sizes, after: Sizes) =>
  [...before].every(([name, size]) => (after.get(name) ?? 0) >= size);
/** A session that lost its history starts another transcript. */
const wentOn = (before: Sizes, after: Sizes) =>
  after.size === before.size && [...before].some(([name, size]) => after.get(name)! > size);

const MIB = 1024 ** 2;
const FREE_MIB = 200;
const FILE_MIB = 300;

/** The disk has 200 MB left and no marker says that the history is back in it. */
export const fullDisk = Effect.fn("vmProve.fullDisk")(function* <E, R, E2, R2>(
  input: RestoreInput<E, R> & {
    /** The transcripts in the guest, below its home. */
    readonly guestFolder: string;
    /** Runs a command in a terminal that is opened for it. */
    readonly shell: (command: string) => Effect.Effect<string, E2, R2>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { client, threadId, send, shell } = input;
  const mirror = vmMirrorDirectory(path, input.base, VmId.make(threadId));
  const folder = path.join(mirror, input.folder);
  const guestFolder = `${VM_GUEST_HOME}/${input.guestFolder}`;
  const marker = path.join(mirror, ".restored");
  const older = `${folder}.older`;
  const sizes = transcriptSizes(folder);

  // As an update finds it: a copy of all of it would not fit, and the guest's is the newer one.
  const filled = yield* shell(
    `head -c ${FILE_MIB}M /dev/zero > ${guestFolder}/vm-prove-both; fallocate -l $(($(df -B1 --output=avail ~ | tail -n 1) - ${FREE_MIB * MIB})) ~/vm-prove-fill && df -BM --output=avail ~ | tail -n 1`,
  );
  yield* send;
  const both = yield* fs.exists(path.join(folder, "vm-prove-both"));
  yield* fs.copy(folder, older);
  yield* send;
  const newest = yield* sizes;
  // As a VM leaves it that stops while Git writes the commit identity.
  yield* shell("git config --global user.name cut; : > ~/.gitconfig.lock; sync; echo cut");
  yield* client["threads.stopVm"]({ threadId });
  yield* fs.remove(folder, { recursive: true });
  yield* fs.rename(older, folder);
  yield* fs.remove(marker);
  const behind = !holds(newest, yield* sizes);
  const updated = yield* send;
  const afterUpdate = yield* sizes;
  const marked = yield* fs.exists(marker);

  yield* client["threads.stopVm"]({ threadId });
  const lacking = path.join(folder, "vm-prove-lacking");
  yield* fs.writeFileString(lacking, "");
  yield* fs.truncate(lacking, FILE_MIB * MIB);
  yield* fs.remove(marker, { force: true });
  const before = yield* sizes;
  const refused = yield* send;
  const opened = (yield* shell(
    `df -BM --output=avail ~ | tail -n 1; ls -d ${guestFolder}/vm-prove-lacking ${guestFolder}.t3-copy 2>/dev/null; echo opened`,
  )).trim();
  const kept = yield* sizes;
  const untouched = (yield* fs.exists(lacking)) && !(yield* fs.exists(marker));
  yield* shell("rm ~/vm-prove-fill; echo freed");
  const freed = yield* send;
  const back = (yield* shell(`stat -c %s ${guestFolder}/vm-prove-lacking`)).trim();
  const after = yield* sizes;
  return {
    healthy: {
      ok:
        both &&
        behind &&
        updated.status === "completed" &&
        marked &&
        holds(newest, afterUpdate) &&
        wentOn(newest, afterUpdate),
      detail: `free: ${filled.trim()}, a file of ${FILE_MIB} MB in both: ${both}; the host's copy was older: ${behind}; the next message: ${updated.status}${updated.status === "completed" ? "" : ` (${updated.error})`}; the host's then has the newest and goes on: ${holds(newest, afterUpdate) && wentOn(newest, afterUpdate)}`,
    },
    full: {
      ok:
        refused.status === "failed" &&
        refused.error.includes("too full") &&
        /^\d+M\nopened$/u.test(opened) &&
        untouched &&
        holds(before, kept) &&
        freed.status === "completed" &&
        back === String(FILE_MIB * MIB) &&
        holds(before, after) &&
        wentOn(before, after),
      detail: `${refused.status}: ${refused.error}; a terminal: ${opened.replaceAll("\n", ", ")}; the host's copy: ${untouched && holds(before, kept) ? "whole" : "not whole"}; with room again: ${freed.status}, what it lacked is there: ${back} bytes, goes on: ${wentOn(before, after)}`,
    },
  };
});

export const cutRestore = Effect.fn("vmProve.cutRestore")(function* <E, R>(
  input: RestoreInput<E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const units = yield* SystemdUnits.SystemdUnits;
  const vmId = VmId.make(input.threadId);
  const folder = path.join(vmMirrorDirectory(path, input.base, vmId), input.folder);
  const sizes = transcriptSizes(folder);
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
  const { status: cut } = yield* Fiber.join(sending);
  const kept = yield* sizes;
  const { status } = yield* input.send;
  const after = yield* sizes;
  const whole = (transcripts: Sizes) => holds(before, transcripts);
  const goesOn = wentOn(before, after);
  const megabytes = (bytes: number) => Math.round(bytes / 1024 ** 2);
  return {
    // The server can make the VM anew within the same run.
    ok: before.size > 0 && whole(kept) && status === "completed" && whole(after) && goesOn,
    detail: `killed after ${megabytes(Number(/^rchar: (\d+)$/mu.exec(read)?.[1]))} of ${megabytes(BULK_BYTES)} MB; that run: ${cut}; the host's ${before.size} transcripts: ${whole(kept) ? "whole" : "not whole"} then, ${whole(after) ? "whole" : "not whole"} after the next one, which ${status} and ${goesOn ? "goes on in one of them" : `leaves ${after.size}`}`,
  };
});
