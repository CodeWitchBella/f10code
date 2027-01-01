import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadVmId, VmId } from "@t3tools/contracts/vm";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { VmRuntime, vmMirrorDirectory } from "@t3tools/vm-firecracker/runtime";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  parseAttachmentFileExtension,
  removeAttachmentFiles,
  resolveAttachmentPathById,
  storedHtmlRenderIds,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { VmBranches } from "../vm/VmBranches.ts";
import { VmGivenCredentials } from "../vm/VmGivenCredentials.ts";
import { VmTaskRaises } from "../vm/VmTaskRaises.ts";
import { vmDiskMarkFiles, VmThreadWorkspace } from "../vm/VmThreadWorkspace.ts";
import { writeVmNotice } from "../vm/threadNotice.ts";
import { vmMembers, vmTreeOf } from "../vm/VmMembers.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class ResourceCleanupError extends Schema.TaggedError<ResourceCleanupError>()(
  "ResourceCleanupError",
  {
    operation: Schema.Literals([
      "terminal",
      "preview",
      "device",
      "attachment",
      "scheduled-tasks",
      "vm",
      "agent-sessions",
    ]),
    threadId: Schema.optional(Schema.String),
    attachmentId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export interface AgentSessions {
  readonly instanceId: ProviderInstanceId;
  readonly ids: ReadonlyArray<string>;
}

export const agentSessions = (
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
): ReadonlyArray<AgentSessions> =>
  providerThreads.flatMap(({ providerInstanceId, nativeThreadRef }) =>
    nativeThreadRef?.nativeId == null
      ? []
      : [{ instanceId: providerInstanceId, ids: [nativeThreadRef.nativeId] }],
  );

/** Its entry can be invalid, or its secrets locked. */
class AgentNotLoadedError extends Schema.TaggedError<AgentNotLoadedError>()("AgentNotLoadedError", {
  instanceId: Schema.String,
}) {
  override get message(): string {
    return `The provider ${this.instanceId} isn't loaded, so its sessions could not be deleted.`;
  }
}

export class ResourceCleanupService extends Context.Reference<{
  readonly cleanupScheduledTasks: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  /** Releases the thread's device claims, as `device_close` does; the devices stay booted. */
  readonly cleanupDevices: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupAttachments: (
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, ResourceCleanupError>;
  /** The `html_render` pages on disk that are named for the thread. */
  readonly listHtmlRenderIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, ResourceCleanupError>;
  /**
   * Deletes the VM of a deleted thread, its transcript mirror and its refs in the project's
   * repository, once no other thread works there.
   */
  readonly cleanupVm: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  /** Deletes what agents keep of a deleted thread outside of its VM. */
  readonly cleanupAgentSessions: (
    threadId: ThreadId,
    known: ReadonlyArray<AgentSessions>,
  ) => Effect.Effect<void, ResourceCleanupError>;
}>("t3/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    cleanupScheduledTasks: () => Effect.void,
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupDevices: () => Effect.void,
    cleanupAttachments: () => Effect.void,
    listHtmlRenderIds: () => Effect.succeed([]),
    cleanupVm: () => Effect.void,
    cleanupAgentSessions: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const previews = yield* PreviewManager.PreviewManager;
    const devices = yield* DeviceService.DeviceService;
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const vmRuntime = yield* VmRuntime;
    const vmGivenCredentials = yield* VmGivenCredentials;
    const vmTaskRaises = yield* VmTaskRaises;
    const vmBranches = yield* VmBranches;
    const vmWorkspace = yield* VmThreadWorkspace;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    const noticeServices = Context.make(ProjectionStore.ProjectionStoreV2, projections).pipe(
      Context.add(EventSink.EventSinkV2, yield* EventSink.EventSinkV2),
      Context.add(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
    );
    return {
      cleanupAgentSessions: Effect.fn("ResourceCleanupService.cleanupAgentSessions")(
        function* (threadId: ThreadId, known: ReadonlyArray<AgentSessions>) {
          // One that opened while the thread was deleted is only in the records, which can be gone.
          const recorded = yield* projections.getThreadRecords(threadId, ["providerThreads"]).pipe(
            Effect.map(({ providerThreads }) => agentSessions(providerThreads)),
            Effect.orElseSucceed(() => []),
          );
          const byInstance = Map.groupBy([...known, ...recorded], ({ instanceId }) => instanceId);
          for (const [instanceId, sessions] of byInstance) {
            const ids = new Set(sessions.flatMap((session) => session.ids));
            if (ids.size === 0) continue;
            const instance = yield* instances.getInstance(instanceId);
            if (instance === undefined && (yield* settings.hasProviderInstance(instanceId))) {
              return yield* new AgentNotLoadedError({ instanceId });
            }
            yield* instance?.vmDeleteSessions?.(threadId, [...ids]) ?? Effect.void;
          }
        },
        (effect, threadId) =>
          Effect.mapError(
            effect,
            (cause) => new ResourceCleanupError({ operation: "agent-sessions", threadId, cause }),
          ),
      ),
      cleanupVm: Effect.fn("ResourceCleanupService.cleanupVm")(
        function* (threadId: ThreadId) {
          const thread = yield* projections.findThread(threadId);
          // A native subagent's work is its parent's, whose VM may still be in use. One from before
          // those named that VM can have one of its own, made by a terminal.
          if (thread?.vmId !== undefined && isProviderNativeSubagentThread(thread)) return;
          const vmId = thread === null ? VmId.make(threadId) : threadVmId(thread);
          // Read after the deletion was recorded, so of threads deleted together the last one sees
          // that no other is left.
          const members = yield* vmMembers(vmId);
          const last = members.length === 0;
          const folder = thread?.vmWorktreePath;
          if (
            !last &&
            folder !== undefined &&
            !members.some(({ vmWorktreePath }) => vmWorktreePath === folder)
          ) {
            yield* Effect.gen(function* () {
              const kept = yield* vmWorkspace.removeWorktree({ vmId, folder }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Couldn't remove a deleted thread's Git worktree from its VM", {
                    threadId,
                    cause,
                  }).pipe(Effect.as(Option.some("other" as const))),
                ),
              );
              if (Option.isNone(kept)) return;
              const parent = members.find(({ id }) => id === thread?.lineage.parentThreadId);
              yield* writeVmNotice((parent ?? members[0]!).id, {
                id: TurnItemId.make(`turn-item:vm-worktree-kept:${threadId}`),
                title: "Kept a deleted thread's folder",
                message: `A deleted thread's work is still in this VM. The folder of "${thread?.title ?? threadId}": ${folder}`,
                vmWorktreeKept: {
                  title: thread?.title ?? threadId,
                  path: folder,
                  branch: thread?.branch ?? null,
                  reason: kept.value,
                },
              });
            }).pipe(Effect.ignoreCause({ log: true }));
          }
          if (last) {
            yield* vmGivenCredentials.forget(vmId);
            yield* vmRuntime.delete(vmId, { forget: true });
            yield* fileSystem.remove(vmMirrorDirectory(path, config.baseDir, vmId), {
              recursive: true,
              force: true,
            });
            yield* Effect.forEach(
              vmDiskMarkFiles(path, config.baseDir, vmId),
              (file) => fileSystem.remove(file, { force: true }),
              { discard: true },
            );
            // Shared by all VMs of the tree, so it stays until no thread is left in any of them.
            const { root, vmIds } = yield* vmTreeOf(vmId);
            const left = yield* Effect.forEach([root, ...vmIds], vmMembers);
            if (left.every(({ length }) => length === 0)) {
              yield* vmTaskRaises.update(root, () => ({}));
            }
          }
          // The project folder may be gone; its refs then went with it.
          yield* Effect.gen(function* () {
            if (thread === null) return;
            const project = yield* projects.get(thread.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return;
            const { branch } = thread;
            const others = yield* projections.listVmThreadIds().pipe(
              Effect.flatMap((ids) =>
                Effect.forEach(
                  ids.filter((id) => id !== threadId),
                  projections.findThread,
                ),
              ),
            );
            // Of any project, since several can be in one repository. A ref kept too long is harmless.
            const shared = others.some((other) => other?.branch === branch);
            yield* vmBranches.forget({
              ...(last ? { vmId } : {}),
              cwd: project.value.workspaceRoot,
              unusedBranch: branch === null || shared ? undefined : branch,
            });
          }).pipe(Effect.ignoreCause({ log: true }));
        },
        Effect.provide(noticeServices),
        (effect, threadId) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "vm", threadId, cause }),
            ),
          ),
      ),
      listHtmlRenderIds: Effect.fn("ResourceCleanupService.listHtmlRenderIds")(function (
        threadId: ThreadId,
      ) {
        return fileSystem.readDirectory(config.attachmentsDir).pipe(
          Effect.map((names) => storedHtmlRenderIds(threadId, names)),
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
          Effect.mapError(
            (cause) => new ResourceCleanupError({ operation: "attachment", threadId, cause }),
          ),
        );
      }),
      cleanupScheduledTasks: Effect.fn("ResourceCleanupService.cleanupScheduledTasks")(function (
        threadId: ThreadId,
      ) {
        return scheduledTasks
          .deleteForThread(threadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ResourceCleanupError({ operation: "scheduled-tasks", threadId, cause }),
            ),
          );
      }),
      cleanupTerminals: Effect.fn("ResourceCleanupService.cleanupTerminals")(function (
        threadId: string,
      ) {
        return terminals
          .close({ threadId, deleteHistory: true })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "terminal", threadId, cause }),
            ),
          );
      }),
      cleanupPreviews: Effect.fn("ResourceCleanupService.cleanupPreviews")(function (
        threadId: string,
      ) {
        return previews
          .close({ threadId: ThreadId.make(threadId) })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "preview", threadId, cause }),
            ),
          );
      }),
      cleanupDevices: Effect.fn("ResourceCleanupService.cleanupDevices")(function* (
        threadId: ThreadId,
      ) {
        // One close per session, so a reconnecting host does not keep the other hosts' claims.
        const sessions = yield* devices.sessionsForThread(threadId);
        const [, failures] = yield* Effect.partition(
          sessions,
          (session) =>
            devices.close({ threadId, hostId: session.hostId, deviceId: session.deviceId }),
          { concurrency: 1 },
        );
        const [failure] = failures;
        if (failure !== undefined)
          return yield* new ResourceCleanupError({ operation: "device", threadId, cause: failure });
      }),
      cleanupAttachments: Effect.fn("ResourceCleanupService.cleanupAttachments")(function (
        attachmentIds: ReadonlyArray<string>,
      ) {
        return Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const extension = parseAttachmentFileExtension(attachmentId);
            const path =
              resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId,
              }) ??
              (extension
                ? resolveAttachmentRelativePath({
                    attachmentsDir: config.attachmentsDir,
                    relativePath: `${attachmentId}.${extension}`,
                  })
                : null);
            return path === null
              ? Effect.void
              : removeAttachmentFiles(fileSystem, path).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ResourceCleanupError({ operation: "attachment", attachmentId, cause }),
                  ),
                );
          },
          { discard: true, concurrency: 4 },
        );
      }),
    };
  }),
);
