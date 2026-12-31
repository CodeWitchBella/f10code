/**
 * Keeps what the agents of an ACP provider instance say about models and options from growing.
 * Upstream shows it to every client for all of the instance's threads, gives each model the options
 * of the session, and keeps what it once heard of a model: each update can add to it for good.
 */
import type * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as Effect from "effect/Effect";

type Coordinator = AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"];
type LiveConfiguration = Parameters<Coordinator["publishLiveConfiguration"]>[1];

/** Of all models with all options that were ever named, in characters of JSON. */
const MAX_CHARS = 8 * 1024 * 1024;

const sizeOf = (value: unknown) => JSON.stringify(value).length;
const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);

/** The coordinator, as one instance's sessions may publish to it. */
export const limitConfiguration = (coordinator: Coordinator): Coordinator => {
  /** Models that were some session's own: upstream keeps their options. */
  const models = new Set<string>();
  /** The longest of each option so far. */
  const options = new Map<string, number>();
  /** The most models of a list so far. Upstream repeats it only when it changes. */
  let listed = 1;
  let warned = false;

  const accept = (configuration: LiveConfiguration) => {
    const { currentModelId, configOptions } = configuration;
    const nextModels = new Set(models);
    if (currentModelId !== null) nextModels.add(currentModelId);
    const nextOptions = new Map(options);
    for (const option of configOptions) {
      nextOptions.set(option.id, Math.max(sizeOf(option), options.get(option.id) ?? 0));
    }
    const perModel = sum(nextOptions.values());
    const nextListed = Math.max(listed, configuration.models.length);
    const shown = nextListed * perModel + sizeOf(configuration.models);
    const kept = nextModels.size * perModel + sum([...nextModels].map((id) => id.length));
    if (Math.max(shown, kept) > MAX_CHARS) return false;
    listed = nextListed;
    for (const id of nextModels) models.add(id);
    for (const [id, size] of nextOptions) options.set(id, size);
    return true;
  };

  return {
    ...coordinator,
    publishLiveConfiguration: Effect.fnUntraced(function* (instanceId, configuration) {
      if (accept(configuration)) {
        return yield* coordinator.publishLiveConfiguration(instanceId, configuration);
      }
      if (!warned) {
        warned = true;
        yield* Effect.logWarning("ACP agents in VMs named too many models or options to show", {
          instanceId,
        });
      }
      // The list alone can still fit: an honest agent can offer thousands of models.
      const listOnly = { ...configuration, configOptions: [], modelOptionIds: [] };
      if (accept(listOnly)) yield* coordinator.publishLiveConfiguration(instanceId, listOnly);
    }),
  };
};
