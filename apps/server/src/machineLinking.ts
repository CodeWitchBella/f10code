import { managedCapabilityDenial, type ManagedPolicySummary } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Whether this server may link to other machines or serve one that links here. It never may, in
 * development builds too. Upstream's linking code stays in the tree behind this, and its tests turn
 * it on through `ServerSettings.layerTest`. Never provide it from a flag, setting, environment
 * variable, policy or release channel. Services read it once, when they are built.
 */
export class MachineLinking extends Context.Reference<boolean>("t3/MachineLinking", {
  defaultValue: () => false,
}) {}

export const MACHINE_LINKING_REFUSED =
  "F10 Code can't link machines yet. Links made earlier stay listed until you forget them, but nothing uses them.";

/** Why links are off here, or undefined where they work: the build first, then a managed policy. */
export const machineLinkingDenial = (policy: ManagedPolicySummary | undefined) =>
  Effect.map(MachineLinking, (on) =>
    on ? managedCapabilityDenial(policy, "linkedEnvironments") : MACHINE_LINKING_REFUSED,
  );
