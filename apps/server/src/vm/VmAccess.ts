/**
 * What each VM thread may reach: its project's settings with its own changes over them. The
 * network proxy, project setups, the MCP routes and page drawing ask here for every request, so a
 * change applies at once, and a thread or settings that can't be read give nothing.
 */
import {
  CommandId,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
  VmAccessError,
  type VmAccessGetInput,
  type VmAccessUpdateInput,
  type VmAccessView,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  applyVmAccessChange,
  isStorableVmAccess,
  resolveVmAccess,
  type VmAccess as ResolvedVmAccess,
  withoutInheritedValues,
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

/**
 * Access belongs to the VM, not to the thread that asks: a native subagent's is its parent's,
 * whose VM it works in.
 */
const accessOwner = Effect.fn("VmAccess.owner")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  let thread = yield* projections.findThread(threadId);
  while (
    thread?.isolation === "vm" &&
    isProviderNativeSubagentThread(thread) &&
    thread.lineage.parentThreadId !== null
  ) {
    thread = yield* projections.findThread(thread.lineage.parentThreadId);
  }
  return thread?.isolation === "vm" ? thread : undefined;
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
    return {
      forThread: Effect.fn("VmAccess.forThread")(
        function* (threadId: ThreadId) {
          const owner = yield* accessOwner(threadId);
          if (owner === undefined) return undefined;
          const current = yield* settings.getSettings;
          return {
            access: resolveVmAccess(current, owner.projectId, owner),
            settings: resolveProjectSettings(current, owner.projectId).settings,
          };
        },
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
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
      changes: Stream.merge(
        settings.streamChanges,
        Stream.unwrap(
          Effect.map(eventSink.latestSequence(), (afterSequence) =>
            eventSink.stream({ afterSequence, eventType: "thread.vm-access-updated" }),
          ),
        ).pipe(Stream.orDie),
      ).pipe(Stream.map(() => undefined)),
    };
  }),
);

const failed = (cause: unknown) => new VmAccessError({ reason: "failed", cause });

const requireThread = Effect.fn("VmAccess.requireThread")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(failed));
  if (thread === null || thread.deletedAt !== null) {
    return yield* new VmAccessError({ reason: "not-found" });
  }
  const owner = yield* accessOwner(threadId).pipe(Effect.mapError(failed));
  if (owner === undefined) return yield* new VmAccessError({ reason: "not-vm" });
  return owner;
});

const viewOf = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread): VmAccessView =>
  resolveVmAccess(settings, thread.projectId, thread).view;

/** A thread's access, or what a new thread in a project would get, for a client to show. */
export const view = Effect.fn("VmAccess.view")(function* (input: VmAccessGetInput) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  if ("threadId" in input) return viewOf(settings, yield* requireThread(input.threadId));
  return resolveVmAccess(
    settings,
    input.projectId,
    applyVmAccessChange(
      {},
      withoutInheritedValues(settings, input.projectId, {}, input.change ?? {}),
    ),
  ).view;
});

/**
 * Changes a thread's own access, for a caller allowed to. A project or server nobody has is
 * refused rather than kept for one that appears later.
 */
export const update = Effect.fn("VmAccess.update")(function* ({
  threadId,
  change,
}: VmAccessUpdateInput) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const thread = yield* requireThread(threadId);
  const added = Object.entries(change.readableProjects ?? {}).flatMap(([projectId, on]) =>
    on === true ? [projectId] : [],
  );
  const projects = new Set<string>(
    added.length === 0
      ? []
      : (yield* (yield* ProjectStore.ProjectStoreV2).list().pipe(Effect.mapError(failed))).map(
          ({ projectId }) => projectId,
        ),
  );
  const unknownProject = added.find((projectId) => !projects.has(projectId));
  if (unknownProject !== undefined) {
    return yield* new VmAccessError({ reason: "unknown-project", detail: unknownProject });
  }
  const servers = new Set<string>(viewOf(settings, thread).mcpServers.map((server) => server.name));
  const unknownServer = Object.entries(change.mcpServers ?? {}).find(
    ([name, on]) => on === true && !servers.has(name),
  )?.[0];
  if (unknownServer !== undefined) {
    return yield* new VmAccessError({ reason: "unknown-mcp-server", detail: unknownServer });
  }
  const applied = withoutInheritedValues(settings, thread.projectId, thread, change);
  if (!isStorableVmAccess(applyVmAccessChange(thread, applied).vmAccess)) {
    return yield* new VmAccessError({ reason: "too-many-entries" });
  }
  yield* threads
    .dispatch({
      type: "thread.vm-access.update",
      commandId: CommandId.make(`server:vm-access:${yield* randomUuidV4}`),
      threadId: thread.id,
      change: applied,
    })
    .pipe(Effect.mapError(failed));
  return viewOf(settings, yield* requireThread(thread.id));
});
