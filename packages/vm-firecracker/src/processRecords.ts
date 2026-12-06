/**
 * Pid records for Firecracker processes, so a restarted server stops VMs a dead
 * server left running, and two servers sharing a T3 home never boot the same disk.
 * A pid alone can be reused; boot id plus start time identifies one process.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
  startTime: Schema.String,
});
type ProcessIdentity = typeof ProcessIdentity.Type;

const VmProcessRecord = Schema.Struct({
  version: Schema.Literal(1),
  stateDir: Schema.String,
  owner: ProcessIdentity,
  firecracker: ProcessIdentity,
  runtimeDirectory: Schema.String,
});
type VmProcessRecord = typeof VmProcessRecord.Type;

const RecordJson = Schema.fromJsonString(VmProcessRecord);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeEffect(RecordJson);

export const RECORD_FILE = "firecracker.pid.json";

/** Where VMs' sockets live: short, since a unix socket path must fit in 107 bytes. */
export const vmRuntimeRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const xdgRuntime = (yield* HostProcess.Environment).XDG_RUNTIME_DIR;
  return xdgRuntime !== undefined && path.isAbsolute(xdgRuntime) && (yield* fs.exists(xdgRuntime))
    ? path.join(xdgRuntime, "t3vm")
    : `/tmp/t3vm-${(yield* HostProcess.UserId) ?? "user"}`;
});

/** `<boot id>:<start time>`, or undefined when the process is gone or a zombie. */
export const processIdentity = Effect.fn("VmRuntime.processIdentity")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const read = (file: string) => fs.readFileString(file).pipe(Effect.option);
  const boot = yield* read("/proc/sys/kernel/random/boot_id");
  const stat = yield* read(`/proc/${pid}/stat`);
  if (Option.isNone(boot) || Option.isNone(stat)) return undefined;
  // Fields after the parenthesised command name, which may itself contain spaces.
  const fields = stat.value.slice(stat.value.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const startTime = fields[19];
  if (state === undefined || state === "Z" || startTime === undefined) return undefined;
  return `${boot.value.trim()}:${startTime}`;
});

export const isAlive = (process: ProcessIdentity) =>
  processIdentity(process.pid).pipe(Effect.map((identity) => identity === process.startTime));

export const writeRecord = Effect.fn("VmRuntime.writeRecord")(function* (
  file: string,
  record: VmProcessRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const pending = `${file}.pending`;
  yield* fs.writeFileString(pending, yield* encodeRecord(record).pipe(Effect.orDie));
  yield* fs.rename(pending, file);
});

/** A missing or unreadable record authorizes nothing. */
export const readRecord = Effect.fn("VmRuntime.readRecord")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRecord), Effect.option);
});

// Never by name: only the exact process the record names, after checking it is that process.
export const killRecorded = Effect.fn("VmRuntime.killRecorded")(function* (
  firecracker: ProcessIdentity,
) {
  for (let attempt = 0; attempt < 100 && (yield* isAlive(firecracker)); attempt++) {
    if (attempt === 0) {
      yield* Effect.sync(() => {
        try {
          process.kill(firecracker.pid, "SIGKILL");
        } catch {}
      });
    }
    yield* Effect.sleep("10 millis");
  }
  return !(yield* isAlive(firecracker));
});

/**
 * Stops Firecracker processes whose owning server is gone, and removes their records
 * and sockets. Records of a live server (another one using this T3 home) stay.
 */
export const reapOrphans = Effect.fn("VmRuntime.reapOrphans")(function* (input: {
  readonly threadsDirectory: string;
  readonly runtimeRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threads = yield* fs
    .readDirectory(input.threadsDirectory)
    .pipe(Effect.orElseSucceed(() => []));
  for (const thread of threads) {
    const file = path.join(input.threadsDirectory, thread, RECORD_FILE);
    const record = yield* readRecord(file);
    if (Option.isNone(record) || (yield* isAlive(record.value.owner))) continue;
    if (!(yield* killRecorded(record.value.firecracker))) {
      yield* Effect.logWarning("Could not stop a VM left by a previous server", { thread });
      continue;
    }
    yield* removeRecord({ file, record: record.value, runtimeRoot: input.runtimeRoot });
  }
});

export const removeRecord = Effect.fn("VmRuntime.removeRecord")(function* (input: {
  readonly file: string;
  readonly record: VmProcessRecord;
  readonly runtimeRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The record lives on disk; only ever delete a socket directory under our own root.
  const relative = path.relative(input.runtimeRoot, input.record.runtimeDirectory);
  if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    yield* fs
      .remove(input.record.runtimeDirectory, { recursive: true, force: true })
      .pipe(Effect.ignore);
  }
  yield* fs.remove(input.file, { force: true }).pipe(Effect.ignore);
});
