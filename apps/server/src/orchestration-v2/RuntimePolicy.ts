import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  managedRuntimeModeCeilingMessage,
  RUNTIME_MODE_LABELS,
} from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { vmThreadFolder } from "@t3tools/contracts/vm";
import { runsInVms } from "@t3tools/shared/vmProviders";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { HOST_THREADS_REFUSED, HostThreads } from "../hostThreads.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/** A VM thread's turn would start on a provider that cannot run inside the thread's VM. */
class RuntimePolicyVmUnsupportedError extends Schema.TaggedError<RuntimePolicyVmUnsupportedError>()(
  "RuntimePolicyVmUnsupportedError",
  {
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    /** What is wrong with an agent that VMs do run. */
    notReady: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.notReady !== undefined) {
      return `Provider instance "${this.providerInstanceId}" is not ready (${this.notReady}). Set it up in Settings → Providers, then try again.`;
    }
    return `This thread runs in a VM, and provider instance "${this.providerInstanceId}" cannot run there. Choose a provider that supports VM threads.`;
  }
}

/**
 * A VM thread's turn would start in a mode that its provider doesn't have there, nor
 * "approval-required", which other providers run in instead.
 */
export class RuntimePolicyVmModeError extends Schema.TaggedError<RuntimePolicyVmModeError>()(
  "RuntimePolicyVmModeError",
  {
    provider: Schema.String,
    supported: Schema.Array(RuntimeMode),
  },
) {
  override get message(): string {
    const modes = this.supported.map((mode) => RUNTIME_MODE_LABELS[mode]).join(" or ");
    return `${this.provider} runs only with ${modes} in a VM thread. Choose that access for the thread, then try again.`;
  }
}

/** Refuses a mode that `providerRuntimeMode` has nothing to step down to for. */
export const refuseUnsupportedVmMode = (
  runtimeMode: RuntimeMode,
  provider: Pick<ServerProvider, "driver" | "displayName" | "supportedRuntimeModes">,
) => {
  const supported = provider.supportedRuntimeModes ?? [];
  return supported.length === 0 || supported.includes(providerRuntimeMode(runtimeMode, supported))
    ? Effect.void
    : Effect.fail(
        new RuntimePolicyVmModeError({
          provider: provider.displayName ?? provider.driver,
          supported,
        }),
      );
};

/** A host thread's turn: the server runs agents only in VMs. */
export class RuntimePolicyHostThreadRefusedError extends Schema.TaggedError<RuntimePolicyHostThreadRefusedError>()(
  "RuntimePolicyHostThreadRefusedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return HOST_THREADS_REFUSED;
  }
}

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
  RuntimePolicyVmUnsupportedError,
  RuntimePolicyVmModeError,
  RuntimePolicyHostThreadRefusedError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly includeWorkspace?: boolean;
    /**
     * Wait for the first check of a VM thread's provider instance, a probe, rather than letting a
     * startup placeholder through. Turn starts set it; command decisions must not.
     */
    readonly awaitProviderCheck?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

const refuseHostThread = (thread: OrchestrationV2AppThread, hostThreads: boolean) =>
  hostThreads
    ? Effect.void
    : Effect.fail(new RuntimePolicyHostThreadRefusedError({ threadId: thread.id }));

/**
 * A VM thread runs in its folder in the guest and nowhere else: no host folder, no fallback to the
 * project root, and only on an instance whose snapshot says it can run inside a VM. A startup
 * placeholder snapshot refuses nothing until a turn start waits for the real check.
 */
const resolveVmThreadPolicy = Effect.fn("RuntimePolicyV2.resolveVmThread")(function* (
  input: Parameters<RuntimePolicyV2Shape["resolve"]>[0],
  maxRuntimeMode: RuntimeMode | undefined,
) {
  const instanceId = input.modelSelection.instanceId;
  const instance = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(
    instanceId,
  );
  const pending =
    input.awaitProviderCheck !== true &&
    instance !== undefined &&
    (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false));
  const snapshot =
    input.awaitProviderCheck === true
      ? yield* ProviderInstanceRegistry.checkedSnapshot(instanceId)
      : yield* instance?.snapshot.getSnapshot ?? Effect.undefined;
  if (!pending && snapshot?.supportsVmIsolation !== true) {
    return yield* new RuntimePolicyVmUnsupportedError({
      threadId: input.thread.id,
      providerInstanceId: instanceId,
      ...(snapshot?.message !== undefined && runsInVms(snapshot.driver)
        ? { notReady: snapshot.message }
        : {}),
    });
  }
  if (snapshot !== undefined) yield* refuseUnsupportedVmMode(input.thread.runtimeMode, snapshot);
  return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: providerRuntimeMode(input.thread.runtimeMode, snapshot?.supportedRuntimeModes),
    interactionMode: input.thread.interactionMode,
    cwd: vmThreadFolder(input.thread),
    isolation: "vm",
    ...(input.thread.vmId === undefined ? {} : { vmId: input.thread.vmId }),
    ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
  });
});

/** Resolves VM threads over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingVmIsolation: Layer.Layer<
  RuntimePolicyV2,
  never,
  | RuntimePolicyV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const hostThreads = yield* HostThreads;
    const { managedPolicy } = serverSettings;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithVmIsolation")(function* (input) {
        if (input.thread.isolation !== "vm") {
          yield* refuseHostThread(input.thread, hostThreads);
          return yield* base.resolve(input);
        }
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* resolveVmThreadPolicy(input, managedPolicy?.limits?.maxRuntimeMode).pipe(
          Effect.provideService(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            providerInstances,
          ),
        );
      }),
    });
  }),
);

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const hostThreads = yield* HostThreads;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        if (input.thread.isolation === "vm") {
          return yield* resolveVmThreadPolicy(input, maxRuntimeMode).pipe(
            Effect.provideService(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              providerInstances,
            ),
          );
        }
        yield* refuseHostThread(input.thread, hostThreads);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const readWorkspace = workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        // A GitHub token set on the provider instance itself names who that agent is.
        const readEnvironment = serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            (settings.providerInstances[input.modelSelection.instanceId]?.environment ?? []).some(
              (variable) => variable.name === "GH_TOKEN" || variable.name === "GITHUB_TOKEN",
            ),
          ),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((instanceSetsToken) =>
            instanceSetsToken ? Effect.succeed({}) : agentEnvironment.forCheckout(cwd),
          ),
        );
        const [workspace, environment] = yield* Effect.all([readWorkspace, readEnvironment], {
          concurrency: 2,
        });
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
