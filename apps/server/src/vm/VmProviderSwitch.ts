import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadVmId } from "@t3tools/contracts/vm";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { VmLoginRecipes } from "./VmLoginAgents.ts";
import { vmMembers } from "./VmMembers.ts";

const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");

const driverOf = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  return yield* adapters.get(instanceId).pipe(
    Effect.map(({ driver }) => driver),
    Effect.orElseSucceed(() => undefined),
  );
});

const OTHER_AGENT =
  "This thread's VM is set up for its first agent. Start a new thread to use another one.";

/**
 * Why a VM thread can't move to another provider instance. A shared VM has one instance's
 * credentials, and a VM that has run is set up for one kind of agent.
 */
export const vmProviderSwitchRefusal = Effect.fn("VmProviderSwitch.refusal")(function* (
  thread: OrchestrationV2AppThread,
  instanceId: ProviderInstanceId,
) {
  if (thread.isolation !== "vm" || instanceId === thread.providerInstanceId) return undefined;
  if ((yield* vmMembers(threadVmId(thread))).some(({ id }) => id !== thread.id)) {
    return "Other threads work in this thread's VM, and they all use one provider instance. Keep this one, or start a new thread.";
  }
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  if ((yield* projections.getMessageCount(thread.id)) === 0) return undefined;
  const next = yield* driverOf(instanceId);
  if (next === undefined) return undefined;
  if (next === ACP_DRIVER) {
    // All ACP agents share this driver.
    const recipes = yield* VmLoginRecipes;
    const agent = recipes.get(instanceId)?.agent;
    const same = agent !== undefined && agent === recipes.get(thread.providerInstanceId)?.agent;
    return same ? undefined : OTHER_AGENT;
  }
  if (next === (yield* driverOf(thread.providerInstanceId))) return undefined;
  // An instance that was removed still names its agent in the thread's record.
  const { providerThreads } = yield* projections.getThreadProviderContext(
    thread.id,
    thread.providerInstanceId,
  );
  return providerThreads.some(
    (candidate) =>
      candidate.providerInstanceId === thread.providerInstanceId && candidate.driver === next,
  )
    ? undefined
    : OTHER_AGENT;
});
