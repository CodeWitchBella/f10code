/**
 * What the user allowed the agents of a VM and of the VMs made for its tasks over the settings' task
 * limits, by the first VM of that tree. Kept apart from the VM's record on purpose: a copy of a VM's
 * access must not take it along, and settings are for every VM.
 */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type VmId, VmTaskRaise } from "@t3tools/contracts/vm";
import { raisedVmTaskLimits, vmTaskLimits } from "@t3tools/shared/vmAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";

const Stored = Schema.fromJsonString(VmTaskRaise);
const encodeStored = Schema.encodeEffect(Stored);
const decodeStored = Schema.decodeUnknownOption(Stored);

export class VmTaskRaisesError extends Schema.TaggedError<VmTaskRaisesError>()(
  "VmTaskRaisesError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} the raised task limits of a VM.`;
  }
}

export class VmTaskRaises extends Context.Service<
  VmTaskRaises,
  {
    /** Empty without one. */
    readonly get: (root: VmId) => Effect.Effect<VmTaskRaise, VmTaskRaisesError>;
    /** Replaces it and returns what it was. One that raises nothing is dropped. */
    readonly update: (
      root: VmId,
      next: (current: VmTaskRaise) => VmTaskRaise,
    ) => Effect.Effect<VmTaskRaise, VmTaskRaisesError>;
  }
>()("t3/vm/VmTaskRaises") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);

  const get = Effect.fn("VmTaskRaises.get")(
    function* (root: VmId) {
      const [row] = yield* sql<{ readonly raise_json: string }>`
        SELECT raise_json FROM f10_vm_task_raises WHERE root_vm_id = ${root}
      `;
      if (row === undefined) return {};
      const raise = decodeStored(row.raise_json);
      if (Option.isSome(raise)) return raise.value;
      yield* Effect.logWarning("A VM's raised task limits can't be read; the settings' hold.", {
        root,
      });
      return {};
    },
    Effect.mapError((cause) => new VmTaskRaisesError({ operation: "read", cause })),
  );

  const write = Effect.fn("VmTaskRaises.write")(
    function* (root: VmId, raise: VmTaskRaise) {
      if (raise.running === undefined && raise.startsPerHour === undefined) {
        yield* sql`DELETE FROM f10_vm_task_raises WHERE root_vm_id = ${root}`;
        return;
      }
      const text = yield* encodeStored(raise);
      yield* sql`
        INSERT INTO f10_vm_task_raises (root_vm_id, raise_json) VALUES (${root}, ${text})
        ON CONFLICT (root_vm_id) DO UPDATE SET raise_json = excluded.raise_json
      `;
    },
    Effect.mapError((cause) => new VmTaskRaisesError({ operation: "write", cause })),
  );

  return VmTaskRaises.of({
    get,
    update: Effect.fn("VmTaskRaises.update")(function* (root, next) {
      const before = yield* get(root);
      yield* write(root, next(before));
      return before;
    }, lock.withPermits(1)),
  });
});

export const layer = Layer.effect(VmTaskRaises, make);

/**
 * The task limits that hold now for the VMs of a tree. Everything that enforces or shows them asks
 * here. What can't be read raises nothing.
 */
export const vmTaskLimitsNow = Effect.fn("vmTaskLimitsNow")(function* (
  root: VmId,
  projectId: ProjectId,
) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const raise = yield* (yield* VmTaskRaises).get(root).pipe(
    Effect.catchTags({
      VmTaskRaisesError: (cause) =>
        Effect.logWarning("Could not read a VM's raised task limits; the settings' hold.", {
          root,
          cause,
        }).pipe(Effect.as<VmTaskRaise>({})),
    }),
  );
  return raisedVmTaskLimits(vmTaskLimits(settings, projectId), raise);
});
