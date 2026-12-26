/**
 * What the settings take from a VM, the VMs made for its tasks lose too, choices they copied from it
 * included. The settings file also changes while no server runs, so what it last gave is stored.
 * What a user takes from one VM, the orchestrator takes from the others in the same commit.
 */
import {
  CommandId,
  type OrchestrationV2AppThread,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  resolveVmAccess,
  vmAccessLostWith,
  type VmAccessSettings,
  vmAccessSettings,
} from "@t3tools/shared/vmAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
     * Takes away what the settings took since the last time. Call it before changing a VM's access:
     * done later, it could take what the user has given since.
     */
    readonly catchUp: Effect.Effect<void, VmTaskAccessError>;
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
    const makers = new Map<string, OrchestrationV2AppThread | null>();
    for (const id of new Set(vms.flatMap((vm) => vm.makers))) makers.set(id, yield* recordOf(id));
    for (const vm of vms) {
      for (const id of vm.makers) {
        const maker = makers.get(id) ?? null;
        const record = yield* recordOf(vm.vmId);
        if (!holdsVmAccess(maker) || !holdsVmAccess(record)) continue;
        const change = vmAccessLostWith(
          resolveVmAccess(settings, maker.projectId, maker),
          resolveVmAccess(now, maker.projectId, maker),
          resolveVmAccess(now, record.projectId, record),
        );
        if (change === undefined) continue;
        yield* threads.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make(`server:vm-task-access:${yield* randomUuidV4}`),
          threadId: record.id,
          change,
        });
      }
    }
  });

  const catchUp = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings;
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
    lock.withPermits(1),
    Effect.withSpan("VmTaskAccess.catchUp"),
  );

  const changes = yield* settingsService.subscribeChanges;
  yield* Stream.concat(Stream.succeed(undefined), changes).pipe(
    Stream.runForEach(() =>
      catchUp.pipe(
        Effect.retry({ schedule: Schedule.exponential("1 second"), times: 5 }),
        Effect.catchCause((cause) =>
          Effect.logWarning("VMs made for tasks may keep access that the settings took away.", {
            cause,
          }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  return VmTaskAccess.of({ catchUp });
});

export const layer = Layer.effect(VmTaskAccess, make);
