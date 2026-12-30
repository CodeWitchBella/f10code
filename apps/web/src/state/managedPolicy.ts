import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "./server";
import { usePrimaryEnvironmentId } from "./environments";

const EMPTY_MANAGED_POLICY_ATOM = Atom.make<ManagedPolicySummary | undefined>(undefined).pipe(
  Atom.withLabel("web-managed-policy:empty"),
);

const managedPolicyAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ManagedPolicySummary | undefined =>
      get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy,
  ).pipe(Atom.withLabel(`web-managed-policy:${environmentId}`)),
);

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

type DriverRules = Pick<ServerConfig, "managedPolicy"> | null | undefined;

// Claude is the one agent VM threads run.
const isVmBlocked = (driver: ProviderDriverKind) => driver !== CLAUDE_DRIVER_KIND;

/** Whether an environment offers `driver`: its policy allows it and it can run there. */
export function isDriverOffered(config: DriverRules, driver: ProviderDriverKind): boolean {
  return isManagedDriverAllowed(config?.managedPolicy, driver) && !isVmBlocked(driver);
}

/** Whether `driver` is ruled out only because VMs can't run it. One the policy disallows is left unmentioned. */
export function isDriverUnsupported(config: DriverRules, driver: ProviderDriverKind): boolean {
  return isManagedDriverAllowed(config?.managedPolicy, driver) && isVmBlocked(driver);
}

/** The policy an environment's administrator applies, or undefined when it is unmanaged. */
export function useManagedPolicy(
  environmentId: EnvironmentId | null | undefined,
): ManagedPolicySummary | undefined {
  return useAtomValue(
    environmentId == null ? EMPTY_MANAGED_POLICY_ATOM : managedPolicyAtomFamily(environmentId),
  );
}

export function usePrimaryManagedPolicy(): ManagedPolicySummary | undefined {
  return useManagedPolicy(usePrimaryEnvironmentId());
}

/**
 * Why a control acting on several environments is unavailable: the first denial any target's
 * policy gives, since one refusing target refuses the whole action.
 */
export function firstManagedDenial(
  policies: Iterable<ManagedPolicySummary | undefined>,
  deny: (policy: ManagedPolicySummary | undefined) => string | undefined,
): string | undefined {
  for (const policy of policies) {
    const denial = deny(policy);
    if (denial !== undefined) return denial;
  }
  return undefined;
}
