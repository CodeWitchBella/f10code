/**
 * What each VM thread may reach: its project's settings with its own changes over them. The
 * network proxy, project setups, the MCP routes and page drawing ask here for every request, so a
 * change applies at once, and a thread or settings that can't be read give nothing.
 */
import {
  CommandId,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
  type VmAccessChange,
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
      changes: Stream.mergeAll(
        [
          settings.streamChanges,
          threadChanges("thread.vm-access-updated"),
          // Its MCP server switches.
          threadChanges("thread.tool-overrides-updated"),
        ],
        { concurrency: "unbounded" },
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
  return resolveVmAccess(settings, input.projectId, applyVmAccessChange({}, input.change ?? {}))
    .view;
});

/**
 * Refuses to turn on a project or server nobody has, rather than keep it for one that appears
 * later. For a person's choice only: a copy of a thread's access is taken as it is.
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

/** Changes a thread's own access, for a caller allowed to. */
export const update = Effect.fn("VmAccess.update")(function* ({
  threadId,
  change,
}: VmAccessUpdateInput) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const thread = yield* requireThread(threadId);
  yield* requireKnown(thread.projectId, change);
  if (!isStorableVmAccess(applyVmAccessChange(thread, change).vmAccess)) {
    return yield* new VmAccessError({ reason: "too-many-entries" });
  }
  yield* threads
    .dispatch({
      type: "thread.vm-access.update",
      commandId: CommandId.make(`server:vm-access:${yield* randomUuidV4}`),
      threadId: thread.id,
      change,
    })
    .pipe(Effect.mapError(failed));
  return viewOf(settings, yield* requireThread(thread.id));
});
