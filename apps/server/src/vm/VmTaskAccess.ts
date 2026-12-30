/**
 * What the settings take from a VM, the VMs made for its tasks lose too, choices they copied from it
 * included. The settings file also changes while no server runs, so what it last gave is stored.
 * What a user takes from one VM, the orchestrator takes from the others in the same commit.
 */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerSettings } from "@t3tools/contracts/settings";
import type { VmId } from "@t3tools/contracts/vm";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  resolveVmAccess,
  vmAccessLostWith,
  type VmAccessSettings,
  vmAccessSettings,
} from "@t3tools/shared/vmAccess";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../serverSettings.ts";
import { holdsVmAccess, vmsFromOthers } from "./VmMembers.ts";

const { fields } = ServerSettings;
const Stored = Schema.fromJsonString(
  Schema.Struct({
    vmForgeAccess: fields.vmForgeAccess,
    vmReadableProjects: fields.vmReadableProjects,
    vmNetworkAllowlist: fields.vmNetworkAllowlist,
    vmNetworkCredentials: fields.vmNetworkCredentials,
    mcpServers: fields.mcpServers,
    projectSettingsOverrides: fields.projectSettingsOverrides,
  }),
);
const encodeStored = Schema.encodeEffect(Stored);
const decodeStored = Schema.decodeUnknownOption(Stored);

export class VmTaskAccessError extends Schema.TaggedError<VmTaskAccessError>()(
  "VmTaskAccessError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not take access that the settings no longer give from the VMs made for tasks.";
  }
}

export class VmTaskAccess extends Context.Service<
  VmTaskAccess,
  {
    /**
     * Makes a change to a VM's access once what the settings took since the last time is gone: taken
     * later, it could be what the user has given since. The settings' next change waits for it, or
     * each could leave a loss to the other. Taking away never fails or holds up the change.
     */
    readonly changing: <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/vm/VmTaskAccess") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settingsService = yield* Settings.ServerSettingsService;
  const lock = yield* Semaphore.make(1);
  let last: string | undefined;

  const takeAway = Effect.fn("VmTaskAccess.takeAway")(function* (
    before: VmAccessSettings,
    now: ServerSettings,
  ) {
    const settings: ServerSettings = { ...now, ...before };
    const recordOf = (id: string) => projections.findThread(ThreadId.make(id));
    const vms = yield* vmsFromOthers().pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );
    // Read once: what the settings took from a VM doesn't depend on what this takes from it.
    const makers = new Map(
      yield* Effect.forEach(new Set(vms.flatMap((vm) => vm.makers)), (id) =>
        Effect.exit(recordOf(id)).pipe(Effect.map((record) => [id, record] as const)),
      ),
    );
    const narrow = Effect.fnUntraced(function* (vmId: VmId, makerId: VmId) {
      const maker = yield* makers.get(makerId)!;
      const record = yield* recordOf(vmId);
      if (!holdsVmAccess(maker) || !holdsVmAccess(record)) return;
      const change = vmAccessLostWith(
        resolveVmAccess(settings, maker.projectId, maker),
        resolveVmAccess(now, maker.projectId, maker),
        resolveVmAccess(now, record.projectId, record),
      );
      if (change === undefined) return;
      yield* threads.dispatch({
        type: "thread.vm-access.update",
        commandId: CommandId.make(`server:vm-task-access:${yield* randomUuidV4}`),
        threadId: record.id,
        change,
      });
    });
    // One that fails keeps no other from losing its own. Failing at the end makes it all run again.
    const failures = (yield* Effect.forEach(vms, (vm) =>
      Effect.forEach(vm.makers, (maker) => Effect.exit(narrow(vm.vmId, maker))),
    ))
      .flat()
      .filter(Exit.isFailure);
    if (failures[0] !== undefined) yield* failures[0];
  });

  const catchUp = Effect.gen(function* () {
    const trusted = yield* settingsService.getTrustedSettings;
    // A file that can't be read took nothing: its defaults would, and for good.
    if (Option.isNone(trusted)) return;
    const settings = trusted.value;
    const text = yield* encodeStored(vmAccessSettings(settings));
    if (text === last) return;
    const [row] = yield* sql<{ readonly settings_json: string }>`
      SELECT settings_json FROM f10_vm_access_settings WHERE id = 1
    `;
    const before = row === undefined ? Option.none() : decodeStored(row.settings_json);
    if (row !== undefined && Option.isNone(before)) {
      yield* Effect.logWarning(
        "Could not read what the settings gave VM threads before; following them from now on.",
      );
    }
    if (Option.isSome(before) && row?.settings_json !== text) {
      yield* takeAway(before.value, settings);
    }
    // Last, so that a server that dies before it does all of it again.
    yield* sql`
      INSERT INTO f10_vm_access_settings (id, settings_json) VALUES (1, ${text})
      ON CONFLICT (id) DO UPDATE SET settings_json = excluded.settings_json
    `;
    last = text;
  }).pipe(
    Effect.mapError((cause) => new VmTaskAccessError({ cause })),
    Effect.withSpan("VmTaskAccess.catchUp"),
  );
  const mayKeepAccess = (cause: Cause.Cause<VmTaskAccessError>) =>
    Effect.logWarning("VMs made for tasks may keep access that the settings took away.", { cause });

  const changes = yield* settingsService.subscribeChanges;
  yield* Stream.concat(Stream.succeed(undefined), changes).pipe(
    Stream.runForEach(() =>
      catchUp.pipe(
        lock.withPermits(1),
        Effect.retry({ schedule: Schedule.exponential("1 second"), times: 5 }),
        Effect.catchCause(mayKeepAccess),
      ),
    ),
    Effect.forkScoped,
  );

  return VmTaskAccess.of({
    changing: Effect.fn("VmTaskAccess.changing")(function* <A, E, R>(
      change: Effect.Effect<A, E, R>,
    ) {
      yield* catchUp.pipe(Effect.catchCause(mayKeepAccess));
      return yield* change;
    }, lock.withPermits(1)),
  });
});

export const layer = Layer.effect(VmTaskAccess, make);
