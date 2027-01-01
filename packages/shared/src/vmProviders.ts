import type { ServerProvider } from "@t3tools/contracts/server";
import { isVmDriver } from "@t3tools/contracts/vm";

type Readiness = Pick<
  ServerProvider,
  "driver" | "enabled" | "installed" | "status" | "auth" | "supportsVmIsolation"
>;

/** An agent that VMs run, but whose instance isn't set up on the server. */
export const vmProviderNotReady = (provider: Readiness): boolean =>
  isVmDriver(provider.driver) &&
  (!provider.enabled ||
    !provider.installed ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.auth.status === "unauthenticated");

/** Not checked yet, as `isProviderCheckPending` has it. A launch waits for the check. */
const isPending = (provider: Readiness): boolean =>
  isVmDriver(provider.driver) &&
  provider.enabled &&
  !provider.installed &&
  provider.status === "warning" &&
  provider.auth.status === "unknown";

/** Whether the server lets a thread use the provider, which one that isn't checked yet may turn out to be. */
export const runsVmThreads = (provider: Readiness): boolean =>
  isPending(provider) || provider.supportsVmIsolation === true;

/**
 * The providers that a new thread may preselect, in the given order: those the server starts a VM
 * thread on. All of them when there are none, so that the user sees what is wrong with one.
 */
export function newThreadProviders<P extends Readiness>(
  providers: ReadonlyArray<P>,
): ReadonlyArray<P> {
  const ready = providers.filter(
    (provider) => isPending(provider) || (runsVmThreads(provider) && !vmProviderNotReady(provider)),
  );
  return ready.length > 0 ? ready : providers;
}

/** Whether a saved, last used or seeded choice of this instance gives way to another provider. */
export const yieldsNewThreads = (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ServerProvider["instanceId"],
): boolean =>
  providers.some((provider) => provider.instanceId === instanceId) &&
  !newThreadProviders(providers).some((provider) => provider.instanceId === instanceId);
