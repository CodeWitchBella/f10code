/**
 * Which slot each slotted thread's VM holds for its lifetime, and so which uid it runs as. Jailed,
 * the map is the user's, in the jailed root, and all of the user's T3 homes share it as they share
 * the slots; isolated, each T3 home has its own, beside its `vm/slots`. Changes happen under `flock` on a sibling file, held by a child process: the kernel
 * releases it with that process, so a server that dies never leaves it held.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { formatSlot, VM_UID_BLOCK } from "./jailer.ts";

export class VmSlotError extends Schema.TaggedError<VmSlotError>()("VmSlotError", {
  // `full`: every slot the user's ids allow is taken.
  reason: Schema.Literals(["lock", "unreadable", "write", "full"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The VMs' slot map failed (${this.reason}).`;
  }
}

const Slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: VM_UID_BLOCK - 1 }));
const SlotMap = Schema.Struct({
  version: Schema.Literal(1),
  /** VM id → slot. */
  slots: Schema.Record(Schema.String, Slot),
});
const SlotMapJson = Schema.fromJsonString(SlotMap);
const decodeMap = Schema.decodeUnknownEffect(SlotMapJson);
const encodeMap = Schema.encodeEffect(SlotMapJson);

export const SLOT_MAP_FILE = "slots.json";
const LOCK_FILE = "slots.lock";
const LOCK_TIMEOUT_SECONDS = "10";

export const makeVmSlots = Effect.fnUntraced(function* (input: {
  /** The user's folder holding the map. */
  readonly mapDirectory: string;
  /** Where each slot's directory is made. */
  readonly slotsDirectory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mapFile = path.join(input.mapDirectory, SLOT_MAP_FILE);

  // Written by rename, so a read never needs the lock. An unreadable map never reads as empty:
  // every slot would look free.
  const read: Effect.Effect<ReadonlyMap<string, number>, VmSlotError> = Effect.gen(function* () {
    const text = yield* fs.readFileString(mapFile).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (text === undefined) return new Map<string, number>();
    return new Map(Object.entries((yield* decodeMap(text)).slots));
  }).pipe(Effect.mapError((cause) => new VmSlotError({ reason: "unreadable", cause })));

  const write = Effect.fnUntraced(
    function* (slots: ReadonlyMap<string, number>) {
      const pending = `${mapFile}.${process.pid}.pending`;
      const text = yield* encodeMap({ version: 1, slots: Object.fromEntries(slots) });
      yield* fs.writeFileString(pending, text, { mode: 0o600 });
      yield* fs.rename(pending, mapFile);
    },
    Effect.mapError((cause) => new VmSlotError({ reason: "write", cause })),
  );

  // `-o`: only flock holds the lock, not the shell; the shell ends when its stdin, this server's
  // pipe, closes, so flock never outlives the server.
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const lockError = (cause?: unknown) => new VmSlotError({ reason: "lock", cause });
        const holder = yield* spawner
          .spawn(
            ChildProcess.make(
              "flock",
              [
                "-o",
                "-w",
                LOCK_TIMEOUT_SECONDS,
                path.join(input.mapDirectory, LOCK_FILE),
                "/bin/sh",
                "-c",
                "echo locked && exec cat",
              ],
              { env: { PATH: "/usr/bin:/bin" }, extendEnv: false },
            ),
          )
          .pipe(Effect.mapError(lockError));
        const first = yield* holder.stdout.pipe(
          Stream.decodeText(),
          Stream.runHead,
          Effect.mapError(lockError),
        );
        if (!Option.getOrElse(first, () => "").startsWith("locked")) return yield* lockError();
        return yield* effect;
      }),
    );

  const lookup = (vmId: string) =>
    read.pipe(Effect.map((slots) => Option.fromNullishOr(slots.get(vmId))));

  /**
   * The VM's slot, assigning it the first free one: in no map entry and with no directory. Its
   * directory is made by `create` under the lock, so there an entry without one is left by a
   * delete whose slot never went back, and it is dropped; a slot with a directory never is.
   */
  const slotFor = Effect.fn("VmSlots.slotFor")(function* <E, R>(
    vmId: string,
    create: (slot: number) => Effect.Effect<void, E, R>,
    /** Slots from 0 up to this are free to take. */
    capacity: number = VM_UID_BLOCK,
  ) {
    const hasDirectory = (slot: number) =>
      fs
        .exists(path.join(input.slotsDirectory, formatSlot(slot)))
        .pipe(Effect.orElseSucceed(() => true));
    const known = yield* lookup(vmId);
    if (Option.isSome(known) && (yield* hasDirectory(known.value))) return known.value;
    return yield* locked(
      Effect.gen(function* () {
        const slots = new Map(yield* read);
        let changed = false;
        for (const [vm, slot] of slots) {
          if (vm !== vmId && !(yield* hasDirectory(slot))) {
            slots.delete(vm);
            changed = true;
          }
        }
        let slot = slots.get(vmId);
        if (slot === undefined) {
          const taken = new Set(slots.values());
          const limit = Math.min(capacity, VM_UID_BLOCK);
          for (let free = 0; free < limit && slot === undefined; free++) {
            // A directory no entry names holds something; it never goes to another thread.
            if (!taken.has(free) && !(yield* hasDirectory(free))) slot = free;
          }
          if (slot === undefined) return yield* new VmSlotError({ reason: "full" });
          slots.set(vmId, slot);
          changed = true;
        }
        if (changed) yield* write(slots);
        if (!(yield* hasDirectory(slot))) yield* create(slot);
        return slot;
      }),
    );
  });

  const freeSlot = Effect.fn("VmSlots.freeSlot")(function* (vmId: string) {
    yield* locked(
      Effect.gen(function* () {
        const slots = new Map(yield* read);
        if (slots.delete(vmId)) yield* write(slots);
      }),
    );
  });

  return { read, lookup, slotFor, freeSlot };
});

export type VmSlots = Effect.Success<ReturnType<typeof makeVmSlots>>;
