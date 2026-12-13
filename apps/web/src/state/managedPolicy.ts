import {
  type EnvironmentId,
  isManagedDriverAllowed,
  type ManagedPolicySummary,
  ProviderDriverKind,
  type ServerConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

import { useServerConfigs } from "./entities";
import { usePrimaryEnvironmentId } from "./environments";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

type DriverRules = Pick<ServerConfig, "managedPolicy" | "sandboxMode"> | null | undefined;

// A sandboxed server runs agents only in VM threads, and Claude is the one agent those run.
const isSandboxBlocked = (config: DriverRules, driver: ProviderDriverKind) =>
  config?.sandboxMode === true && driver !== CLAUDE_DRIVER_KIND;

/** Whether an environment offers `driver`: its policy allows it and its sandbox can run it. */
export function isDriverOffered(config: DriverRules, driver: ProviderDriverKind): boolean {
  return isManagedDriverAllowed(config?.managedPolicy, driver) && !isSandboxBlocked(config, driver);
}

/** Whether only the sandbox rules `driver` out. One the policy disallows is left unmentioned. */
export function isDriverUnsupported(config: DriverRules, driver: ProviderDriverKind): boolean {
  return isManagedDriverAllowed(config?.managedPolicy, driver) && isSandboxBlocked(config, driver);
}

/** The policy an environment's administrator applies, or undefined when it is unmanaged. */
export function useManagedPolicy(
  environmentId: EnvironmentId | null | undefined,
): ManagedPolicySummary | undefined {
  const serverConfigs = useServerConfigs();
  return environmentId == null ? undefined : serverConfigs.get(environmentId)?.managedPolicy;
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

export interface ManagedInstanceLocks {
  /** Keys inside the instance's `config` users cannot change. */
  readonly configKeys: ReadonlySet<string>;
  /** Environment variables users cannot edit, rename, or remove. */
  readonly environmentNames: ReadonlySet<string>;
  /** Under a runtime-mode ceiling every variable is the administrator's, not only named ones. */
  readonly wholeEnvironment: boolean;
  readonly reason: string;
}

/** What the policy pins on instances of `driver`, or undefined when nothing is. */
export function managedInstanceLocks(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
  resolve: MessageResolver = m,
): ManagedInstanceLocks | undefined {
  const paths = policy?.limits?.providers?.lockedInstanceFields?.[driver];
  if (policy === undefined || paths === undefined || paths.length === 0) return undefined;
  const fieldsUnder = (prefix: string) =>
    new Set(paths.flatMap((path) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : [])));
  return {
    configKeys: fieldsUnder("config."),
    environmentNames: fieldsUnder("environment."),
    wholeEnvironment: paths.includes("environment"),
    reason: resolve(msg`Managed by ${{ organization: policy.organization }}.`),
  };
}
