/**
 * Which slot, and so which uid, each isolated VM holds. The user's map has one writer for all its
 * F10 homes, `f10-vm-launch slot` (`nix/f10-vm-launch/src/slots.rs`). A host server reads it
 * directly (it is written by rename); a sandboxed one asks the host VM broker, which runs the same.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { vmIdOfUnit, vmUnitName } from "./processRecords.ts";
import { brokerVmAccess, makeVmAccess, type SlotVm, type VmAccess } from "./vmAccess.ts";
import type { VmBrokerClient, VmBrokerError } from "./vmBroker.ts";
import { formatSlot, SLOT_LIMIT } from "./vmLayout.ts";

export class VmSlotError extends Schema.TaggedError<VmSlotError>()("VmSlotError", {
  // `full`: every slot the user's ids allow is taken. `launcher`: `slot` (or the broker) failed
  // otherwise.
  reason: Schema.Literals(["unreadable", "full", "launcher"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const detail = this.detail === undefined ? "" : ` ${this.detail}`;
    return `The VMs' slot map failed (${this.reason}).${detail}`;
  }
}

const Slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SLOT_LIMIT - 1 }));
const SlotMap = Schema.Struct({
  version: Schema.Literal(1),
  /** VM id → its slot, the slots folder it is in, and its unit. */
  slots: Schema.Record(
    Schema.String,
    Schema.Struct({
      slot: Slot,
      slotsDirectory: Schema.String,
      unit: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeMap = Schema.decodeUnknownEffect(Schema.fromJsonString(SlotMap));

export const SLOT_MAP_FILE = "slots.json";

/** `slot`'s exit codes, as `main.rs` lists them. */
const EXIT_MAP = 76;
const EXIT_FULL = 77;

interface VmSlotsInput {
  /** The user's folder holding the map. */
  readonly mapDirectory: string;
  /** This F10 home's `vm/slots`, where each slot's directory is. */
  readonly slotsDirectory: string;
  /**
   * The launcher that runs `slot`: the image folder's, this server's own pin, never root's, whose
   * version may predate `slot`.
   */
  readonly launcher: Effect.Effect<string>;
  /** The user manager's, which the launcher asks whether a stale entry's unit still runs. */
  readonly runtimeDirectory: string | undefined;
}

/** A home's slots, from what reads and changes the map. */
const slotsOver = Effect.fnUntraced(function* (input: {
  readonly slotsDirectory: string;
  /** This home's VMs and their slots. An unreadable map never reads as empty: every slot would look free. */
  readonly read: Effect.Effect<ReadonlyMap<string, number>, VmSlotError>;
  /** A slot for the VM, its directory (re)made. */
  readonly allocate: (vmId: string) => Effect.Effect<number, VmSlotError>;
  readonly release: (vmId: string) => Effect.Effect<void, VmSlotError>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { read } = input;

  const lookup = (vmId: string) =>
    read.pipe(Effect.map((slots) => Option.fromNullishOr(slots.get(vmId))));

  /**
   * The VM's slot: the one the map gives it while its directory exists, else a new allocation,
   * which (re)makes the directory.
   */
  const slotFor = Effect.fn("VmSlots.slotFor")(function* (vmId: string) {
    const known = yield* lookup(vmId);
    const kept =
      Option.isSome(known) &&
      (yield* fs
        .exists(path.join(input.slotsDirectory, formatSlot(known.value)))
        .pipe(Effect.orElseSucceed(() => false)));
    if (kept) return known.value;
    return yield* input.allocate(vmId);
  });

  /**
   * Frees the VM's slot once its directory is gone and its unit isn't loaded. Never fails: the
   * image folder's launcher is missing after an update until the next start, and the next
   * allocation drops the stale entry anyway.
   */
  const freeSlot = Effect.fn("VmSlots.freeSlot")(function* (vmId: string) {
    yield* input
      .release(vmId)
      .pipe(
        Effect.catch((cause) => Effect.logWarning("Could not free a VM's slot", { vmId, cause })),
      );
  });

  return { read, lookup, slotFor, freeSlot };
});

export type VmSlots = Effect.Success<ReturnType<typeof slotsOver>>;

export const makeVmSlots = Effect.fnUntraced(function* (input: VmSlotsInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mapFile = path.join(input.mapDirectory, SLOT_MAP_FILE);

  const read: Effect.Effect<ReadonlyMap<string, number>, VmSlotError> = Effect.gen(function* () {
    const text = yield* fs.readFileString(mapFile).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (text === undefined) return new Map<string, number>();
    return new Map(
      Object.entries((yield* decodeMap(text)).slots)
        .filter(([, entry]) => entry.slotsDirectory === input.slotsDirectory)
        .map(([vm, entry]) => [vm, entry.slot]),
    );
  }).pipe(Effect.mapError((cause) => new VmSlotError({ reason: "unreadable", cause })));

  /** `f10-vm-launch slot <op>` for the VM, and what it printed. */
  const runSlot = Effect.fnUntraced(
    function* (op: "allocate" | "release", vmId: string) {
      const launcher = yield* input.launcher;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          launcher,
          [
            "slot",
            op,
            "--map",
            input.mapDirectory,
            "--slots-dir",
            input.slotsDirectory,
            "--vm",
            vmId,
          ],
          {
            env: {
              PATH: "/usr/bin:/bin",
              ...(input.runtimeDirectory === undefined
                ? {}
                : { XDG_RUNTIME_DIR: input.runtimeDirectory }),
            },
            extendEnv: false,
            stdin: "ignore",
          },
        ),
      );
      const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [text(child.stdout), text(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode === 0) return stdout.trim();
      return yield* new VmSlotError({
        reason: exitCode === EXIT_MAP ? "unreadable" : exitCode === EXIT_FULL ? "full" : "launcher",
        detail: stderr.trim() || `${launcher} exited with code ${exitCode}.`,
      });
    },
    Effect.scoped,
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(new VmSlotError({ reason: "launcher", cause })),
    }),
  );

  return yield* slotsOver({
    slotsDirectory: input.slotsDirectory,
    read,
    allocate: Effect.fnUntraced(function* (vmId: string) {
      const printed = yield* runSlot("allocate", vmId);
      const slot = Number(printed);
      if (!/^[0-9]+$/u.test(printed) || slot >= SLOT_LIMIT) {
        return yield* new VmSlotError({ reason: "launcher", detail: `It printed "${printed}".` });
      }
      return slot;
    }),
    release: (vmId) => runSlot("release", vmId).pipe(Effect.asVoid),
  });
});

/** A sandboxed server's slots: the broker's home (`vm/slots`, the same path inside and out). */
const makeBrokerVmSlots = (broker: VmBrokerClient, slotsDirectory: string) => {
  const slotError = (error: VmBrokerError) =>
    new VmSlotError({
      reason:
        error.code === EXIT_MAP ? "unreadable" : error.code === EXIT_FULL ? "full" : "launcher",
      detail: error.message,
      cause: error,
    });
  const unexpected = (type: string) =>
    new VmSlotError({ reason: "launcher", detail: `The host VM broker answered ${type}.` });
  return slotsOver({
    slotsDirectory,
    read: broker.call({ op: "slots" }).pipe(
      Effect.mapError(slotError),
      Effect.flatMap((reply) =>
        reply.type === "slots"
          ? Effect.succeed(
              new Map(
                reply.slots.flatMap(({ unit, slot }) => {
                  const vmId = vmIdOfUnit(unit);
                  return vmId === undefined ? [] : [[vmId, slot] as const];
                }),
              ),
            )
          : Effect.fail(unexpected(reply.type)),
      ),
    ),
    allocate: (vmId) =>
      broker.call({ op: "allocate", unit: vmUnitName(vmId) }).pipe(
        Effect.mapError(slotError),
        Effect.flatMap((reply) =>
          reply.type === "slot" && reply.slot < SLOT_LIMIT
            ? Effect.succeed(reply.slot)
            : Effect.fail(unexpected(reply.type)),
        ),
      ),
    release: (vmId) =>
      broker.call({ op: "release", unit: vmUnitName(vmId) }).pipe(
        Effect.mapError(slotError),
        Effect.flatMap((reply) =>
          reply.type === "done" ? Effect.void : Effect.fail(unexpected(reply.type)),
        ),
      ),
  });
};

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

export interface VmSlotHostShape {
  readonly slots: (input: VmSlotsInput) => Effect.Effect<VmSlots, never, HostServices>;
  /** What grants `vm`'s uid its files; `setfacl` revokes them. */
  readonly access: (setfacl: string, vm: SlotVm) => Effect.Effect<VmAccess, never, HostServices>;
}

/**
 * Where the VM runtime takes isolated VMs' slots and file access from: the launcher and `setfacl`
 * on the host, or the host VM broker in a sandboxed server (`vmHost.ts`).
 */
export const VmSlotHost = Context.Reference<VmSlotHostShape>(
  "@t3tools/vm-firecracker/vmSlots/VmSlotHost",
  { defaultValue: () => ({ slots: makeVmSlots, access: (setfacl) => makeVmAccess(setfacl) }) },
);

export const brokerSlotHost = (broker: VmBrokerClient): VmSlotHostShape => ({
  slots: (input) => makeBrokerVmSlots(broker, input.slotsDirectory),
  access: (setfacl, vm) =>
    makeVmAccess(setfacl).pipe(Effect.map((local) => brokerVmAccess(broker, local, vm))),
});
