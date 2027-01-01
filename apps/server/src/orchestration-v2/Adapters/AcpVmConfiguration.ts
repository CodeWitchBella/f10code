/**
 * Limits the models and options that agents make upstream show to every client. Upstream can keep
 * each option that was ever named for each model of the list, so what clients get is at most
 * MODELS times OPTION_CHARS.total, and one thread adds at most MODELS times OPTION_CHARS.thread.
 */
import type * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

type Coordinator = AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"];

// OpenCode 2.7.0 with the keys of eight providers lists 519 models, 356 of them OpenRouter's, and
// its options have 800 characters. Kiro's have 2,800, the most in the recorded sessions.
export const MODELS = 1_000;
const OPTION_CHARS = { thread: 6_000, total: 24_000 };
/** Models that a session was on. Upstream keeps the options of each, also when it isn't listed. */
const USED_MODELS = { thread: 40, total: 1_000 };

/** Whether a thread may name `id`. It pays for what is new, so what others named is free. */
const makeShares = (limit: { readonly thread: number; readonly total: number }) => {
  const sizes = new Map<string, number>();
  const used = new Map<ThreadId, number>();
  let total = 0;
  return (threadId: ThreadId, id: string, size: number) => {
    const added = size - (sizes.get(id) ?? 0);
    if (added <= 0) return true;
    const own = (used.get(threadId) ?? 0) + added;
    if (own > limit.thread || total + added > limit.total) return false;
    sizes.set(id, size);
    used.set(threadId, own);
    total += added;
    return true;
  };
};

/** For one instance: the coordinator that a thread's session gets. */
export const makeConfigurationLimit = () => {
  const mayShow = makeShares(OPTION_CHARS);
  const mayUse = makeShares(USED_MODELS);
  return (threadId: ThreadId, coordinator: Coordinator): Coordinator => {
    const shows = (option: { readonly id: string }) =>
      mayShow(threadId, option.id, JSON.stringify(option).length);
    return {
      ...coordinator,
      publishLiveConfiguration: (instanceId, { currentModelId, ...configuration }) =>
        coordinator.publishLiveConfiguration(instanceId, {
          ...configuration,
          models: configuration.models
            .filter(({ id }, at) => at < MODELS || id === currentModelId)
            .map(({ reasoningEffort, ...model }) =>
              reasoningEffort != null && shows(reasoningEffort)
                ? { ...model, reasoningEffort }
                : model,
            ),
          currentModelId:
            currentModelId !== null && mayUse(threadId, currentModelId, 1) ? currentModelId : null,
          configOptions: configuration.configOptions.filter(shows),
        }),
    };
  };
};
