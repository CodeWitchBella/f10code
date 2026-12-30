/**
 * What each VM may reach: its project's settings, its own changes over them, kept with the thread
 * it is named for, and what the user gave it alone (`VmGivenCredentials`). Everything that serves a
 * VM asks here for every request, so a change applies at once, and what can't be read gives nothing.
 */
import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import {
  threadVmId,
  type VmAccessChange,
  VmAccessError,
  type VmAccessGetInput,
  type VmAccessUpdateInput,
  type VmAccessView,
} from "@t3tools/contracts/vm";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  addsTooManyVmEntries,
  applyVmAccessChange,
  resolveVmAccess,
  type VmAccess as ResolvedVmAccess,
  vmTaskLimits,
} from "@t3tools/shared/vmAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmGivenCredentials } from "./VmGivenCredentials.ts";
import { vmMembers, vmRecordOf, vmRecordsBelow, vmTreeOf } from "./VmMembers.ts";
import { VmTaskAccess } from "./VmTaskAccess.ts";
import { VmTaskRaises } from "./VmTaskRaises.ts";

/** The access of the VM that a record is kept for, under `settings`. */
const accessOf = Effect.fn("VmAccess.accessOf")(function* (
  settings: ServerSettingsValue,
  record: OrchestrationV2AppThread,
) {
  const given = yield* (yield* VmGivenCredentials).list(threadVmId(record));
  return resolveVmAccess(settings, record.projectId, record, given);
});

/** The access of the VM a thread works in, now; undefined for a thread that has none. */
export const accessNow = Effect.fn("VmAccess.accessNow")(function* (threadId: ThreadId) {
  const record = yield* vmRecordOf(threadId);
  if (record === undefined) return undefined;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  return yield* accessOf(settings, record);
});

export class VmAccess extends Context.Service<
  VmAccess,
  {
    /** The access of the VM a thread works in, now; undefined for a host thread or one unreadable. */
    readonly forThread: (threadId: ThreadId) => Effect.Effect<
      | {
          readonly access: ResolvedVmAccess;
          /** The settings of the thread's project that `access` came from. */
          readonly settings: ServerSettingsValue;
        }
      | undefined
    >;
    /** Something that decides a thread's access changed. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/vm/VmAccess") {}

export const layer = Layer.effect(
  VmAccess,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const eventSink = yield* EventSink.EventSinkV2;
    const given = yield* VmGivenCredentials;
    // Starts with one, so what was missed between a failure and the next try is checked too.
    const threadChanges = (eventType: OrchestrationV2DomainEvent["type"]): Stream.Stream<unknown> =>
      Stream.unwrap(
        Effect.map(eventSink.latestSequence(), (afterSequence) =>
          Stream.concat(Stream.succeed(undefined), eventSink.stream({ afterSequence, eventType })),
        ),
      ).pipe(
        Stream.catchCause((cause) =>
          Stream.fromEffectDrain(
            Effect.logWarning("Lost the changes to VM threads' access; watching again", {
              cause,
            }).pipe(Effect.andThen(Effect.sleep("1 second"))),
          ).pipe(Stream.concat(Stream.suspend(() => threadChanges(eventType)))),
        ),
      );
    return {
      forThread: Effect.fn("VmAccess.forThread")(
        function* (threadId: ThreadId) {
          const owner = yield* vmRecordOf(threadId);
          if (owner === undefined || (yield* projections.findThread(threadId))?.deletedAt != null) {
            return undefined;
          }
          const current = yield* settings.getSettings;
          return {
            access: yield* accessOf(current, owner),
            settings: resolveProjectSettings(current, owner.projectId).settings,
          };
        },
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.provideService(VmGivenCredentials, given),
        (effect, threadId) =>
          effect.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read a VM thread's access; it gets none.", {
                threadId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          ),
      ),
      changes: Stream.mergeAll(
        [
          settings.streamChanges,
          given.changes,
          threadChanges("thread.vm-access-updated"),
          // Its MCP server switches.
          threadChanges("thread.tool-overrides-updated"),
          // It goes, while its VM can stay for others.
          threadChanges("thread.deleted"),
        ],
        { concurrency: "unbounded" },
      ).pipe(Stream.map(() => undefined)),
    };
  }),
);

const failed = (cause: unknown) => new VmAccessError({ reason: "failed", cause });

/** The thread whose record has the access of the VM that a thread works in. */
const requireRecord = Effect.fn("VmAccess.requireRecord")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(failed));
  if (thread === null || thread.deletedAt !== null) {
    return yield* new VmAccessError({ reason: "not-found" });
  }
  const record = yield* vmRecordOf(threadId).pipe(Effect.mapError(failed));
  if (record === undefined) return yield* new VmAccessError({ reason: "not-vm" });
  return record;
});

/** With the titles of the threads handed over, some of which clients no longer list. */
const withThreadTitles = Effect.fn("VmAccess.withThreadTitles")(function* (view: VmAccessView) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const handedOver = yield* Effect.forEach(view.handedOver, ({ threadId }) =>
    Effect.map(projections.findThread(threadId), (thread) =>
      thread === null || thread.deletedAt !== null
        ? { threadId, unreadable: "deleted" as const }
        : {
            threadId,
            title: thread.title,
            ...(thread.isolation === "vm" ? {} : { unreadable: "host" as const }),
          },
    ),
  ).pipe(Effect.mapError(failed));
  return { ...view, handedOver } satisfies VmAccessView;
});

/** What the user raised for the VMs that a record's shares its task limits with. */
const taskRaiseRows = Effect.fn("VmAccess.taskRaiseRows")(function* (
  settings: ServerSettingsValue,
  record: OrchestrationV2AppThread,
) {
  const { root } = yield* vmTreeOf(threadVmId(record));
  const raise = yield* (yield* VmTaskRaises).get(root);
  const limits = vmTaskLimits(settings, record.projectId);
  return (["running", "startsPerHour"] as const).flatMap((limit) => {
    const value = raise[limit];
    return value === undefined ? [] : [{ limit, value, setting: limits[limit] }];
  });
});

const threadView = Effect.fn("VmAccess.threadView")(function* (
  settings: ServerSettingsValue,
  threadId: ThreadId,
) {
  const record = yield* requireRecord(threadId);
  const { view: resolved } = yield* accessOf(settings, record).pipe(Effect.mapError(failed));
  const below = yield* vmRecordsBelow(record).pipe(Effect.mapError(failed));
  const taskRaise = yield* taskRaiseRows(settings, record).pipe(Effect.mapError(failed));
  const view = {
    ...(yield* withThreadTitles(resolved)),
    ...(below.length === 0 ? {} : { startedVms: true as const }),
    ...(taskRaise.length === 0 ? {} : { taskRaise }),
  } satisfies VmAccessView;
  const others = (yield* vmMembers(threadVmId(record)).pipe(Effect.mapError(failed))).filter(
    ({ id }) => id !== threadId,
  );
  // Without others the thread's own record says it all, as it does for clients.
  if (others.length === 0 && record.id === threadId) return view;
  return {
    ...view,
    shared: {
      threads: others.length,
      changed: record.vmAccess !== undefined || record.toolOverrides?.mcpServers !== undefined,
    },
  } satisfies VmAccessView;
});

/** A thread's access, or what a new thread in a project would get, for a client to show. */
export const view = Effect.fn("VmAccess.view")(function* (input: VmAccessGetInput) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  if ("threadId" in input) return yield* threadView(settings, input.threadId);
  return yield* withThreadTitles(
    resolveVmAccess(settings, input.projectId, applyVmAccessChange({}, input.change ?? {})).view,
  );
});

/**
 * Refuses what nobody has, or a later one of that name would get it, and threads outside a VM. For a
 * person's choice only: a copy of a VM's access is taken as it is.
 */
export const requireKnown = Effect.fn("VmAccess.requireKnown")(function* (
  projectId: ProjectId,
  change: VmAccessChange,
) {
  const added = Object.entries(change.readableProjects ?? {}).flatMap(([id, on]) =>
    on === true ? [id] : [],
  );
  if (added.length > 0) {
    const projects = yield* (yield* ProjectStore.ProjectStoreV2)
      .list()
      .pipe(Effect.mapError(failed));
    const known = new Set<string>(projects.map((project) => project.projectId));
    const unknown = added.find((id) => !known.has(id));
    if (unknown !== undefined) {
      return yield* new VmAccessError({ reason: "unknown-project", detail: unknown });
    }
  }
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const [id, on] of Object.entries(change.handedOver ?? {})) {
    if (on === null) continue;
    const thread = yield* projections.findThread(ThreadId.make(id)).pipe(Effect.mapError(failed));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new VmAccessError({ reason: "unknown-thread", detail: id });
    }
    if (thread.isolation !== "vm") {
      return yield* new VmAccessError({ reason: "host-thread", detail: thread.title });
    }
  }
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const servers = new Set<string>(
    resolveVmAccess(settings, projectId, {}).view.mcpServers.map(({ name }) => name),
  );
  const unknownServer = Object.entries(change.mcpServers ?? {}).find(
    ([name, on]) => on === true && !servers.has(name),
  )?.[0];
  if (unknownServer !== undefined) {
    return yield* new VmAccessError({ reason: "unknown-mcp-server", detail: unknownServer });
  }
});

/** Changes the access of a thread's VM, for a caller allowed to. */
export const update = Effect.fn("VmAccess.update")(function* ({
  threadId,
  change,
  removeGiven = [],
  endTaskRaise = [],
}: VmAccessUpdateInput) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const record = yield* requireRecord(threadId);
  yield* requireKnown(record.projectId, change);
  if (addsTooManyVmEntries(record.vmAccess, change)) {
    return yield* new VmAccessError({ reason: "too-many-entries" });
  }
  if (removeGiven.length > 0) {
    yield* (yield* VmGivenCredentials)
      .remove(threadVmId(record), removeGiven)
      .pipe(Effect.mapError(failed));
  }
  if (endTaskRaise.length > 0) {
    const { root } = yield* vmTreeOf(threadVmId(record)).pipe(Effect.mapError(failed));
    yield* (yield* VmTaskRaises)
      .update(root, ({ running, startsPerHour }) => ({
        ...(running === undefined || endTaskRaise.includes("running") ? {} : { running }),
        ...(startsPerHour === undefined || endTaskRaise.includes("startsPerHour")
          ? {}
          : { startsPerHour }),
      }))
      .pipe(Effect.mapError(failed));
  }
  if (Object.keys(change).length > 0) {
    const dispatched = threads.dispatch({
      type: "thread.vm-access.update",
      commandId: CommandId.make(`server:vm-access:${yield* randomUuidV4}`),
      threadId: record.id,
      change,
    });
    yield* (yield* VmTaskAccess).changing(dispatched).pipe(Effect.mapError(failed));
  }
  return yield* threadView(settings, threadId);
});
