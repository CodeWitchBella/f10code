import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { getOnboardingProviderState } from "./providerReadiness.logic";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

// Ready agents first, then ones that need a sign-in or a look. Never ranked by vendor.
const FOUND_ORDER = { ready: 0, signIn: 1, attention: 2 } as const;
type FoundState = keyof typeof FOUND_ORDER;

const isFoundState = (state: string): state is FoundState => state in FOUND_ORDER;

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
// Dev servers register these free agents (see ProviderInstanceRegistryHydration.ts). They are always
// ready, so they would tell a new machine it is set up; they wait under More agents instead.
const DEV_REPLAY_INSTANCE_IDS: ReadonlySet<ProviderInstanceId> = new Set([
  ProviderInstanceId.make("devReplay"),
  ProviderInstanceId.make("vmReplay"),
]);

/**
 * An agent's state for new threads on this computer. The server also lists agents that only some
 * projects turn on, lists an agent it could not load as off, which Turn on cannot fix, and can pass
 * a CLI whose version it knows is broken.
 */
export function welcomeAgentState(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
) {
  if (!isProviderAvailable(provider)) return "attention";
  if (settings && !resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)) {
    return "disabled";
  }
  const state = getOnboardingProviderState(provider);
  if (state === "ready" && provider.compatibilityAdvisory?.status === "broken") return "attention";
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  return state === "checking" && provider.driver === ACP_REGISTRY_DRIVER ? "attention" : state;
}

/** Claude Code, Codex, and Antigravity head the Welcome page in this order, whatever their state. */
const FIRST_CLASS_AGENT_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
export type FirstClassAgentDriver = (typeof FIRST_CLASS_AGENT_DRIVERS)[number];
export const isFirstClassAgentDriver = (driver: string): driver is FirstClassAgentDriver =>
  (FIRST_CLASS_AGENT_DRIVERS as ReadonlyArray<string>).includes(driver);

const firstClassAgents = (allowed: ReadonlyArray<ServerProvider>) =>
  FIRST_CLASS_AGENT_DRIVERS.flatMap((driver) => {
    const pick =
      allowed.find((provider) => provider.instanceId === driver && provider.driver === driver) ??
      allowed.find(
        (provider) =>
          provider.driver === driver && !DEV_REPLAY_INSTANCE_IDS.has(provider.instanceId),
      );
    return pick === undefined ? [] : [pick];
  });

const COPILOT_DRIVER = ProviderDriverKind.make("githubCopilot");

/** Welcome cannot install Copilot, so it guides Copilot's sign-in only once the CLI is there. */
export const welcomeGuidesSignIn = (provider: ServerProvider) =>
  provider.driver === COPILOT_DRIVER &&
  provider.installed &&
  provider.auth.status === "unauthenticated" &&
  provider.setup?.canAuthenticate === true;

/**
 * Whether the Welcome page guides this instance's setup. It guides the first-class rows and a
 * signed-out Copilot, so a second account of a first-class agent, such as `codex-work`, is set up
 * in Settings instead.
 */
export const welcomeGuidesInstance = (
  allowed: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
) =>
  [...firstClassAgents(allowed), ...allowed.filter(welcomeGuidesSignIn)].some(
    (provider) => provider.instanceId === instanceId,
  );

/**
 * Splits agents into the Welcome page's groups. Agents still being checked go with the ones to
 * add, so a slow check drops none. Only `unsupported` holds agents the server cannot run.
 */
export function groupWelcomeAgents(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  settings: ComputerSettings | null | undefined,
  nameOf: (provider: ServerProvider) => string,
  isAllowed: (provider: ServerProvider) => boolean,
  isUnsupported: (provider: ServerProvider) => boolean,
) {
  const found: Array<{ readonly provider: ServerProvider; readonly state: FoundState }> = [];
  const available: ServerProvider[] = [];
  const allowed = (providers ?? []).filter(isAllowed);
  const firstClass = firstClassAgents(allowed);
  let checking = providers == null;
  let readyCount = 0;
  for (const provider of allowed) {
    const state = welcomeAgentState(provider, settings);
    const devReplay = DEV_REPLAY_INSTANCE_IDS.has(provider.instanceId);
    if (state === "ready" && !devReplay) readyCount += 1;
    if (state === "checking") checking = true;
    if (firstClass.includes(provider)) continue;
    if (isFoundState(state) && !devReplay) found.push({ provider, state });
    else available.push(provider);
  }
  const byName = (a: ServerProvider, b: ServerProvider) => nameOf(a).localeCompare(nameOf(b));
  found.sort(
    (a, b) => FOUND_ORDER[a.state] - FOUND_ORDER[b.state] || byName(a.provider, b.provider),
  );
  available.sort(byName);
  const unsupported = new Map<ProviderDriverKind, ServerProvider>();
  for (const provider of providers ?? []) {
    // ACP Registry agents share one driver and are the user's own additions, not agents to offer.
    if (provider.driver === ACP_REGISTRY_DRIVER || !isUnsupported(provider)) continue;
    // Named after the default instance, not a second account.
    if (!unsupported.has(provider.driver) || provider.instanceId === String(provider.driver)) {
      unsupported.set(provider.driver, provider);
    }
  }
  return {
    checking,
    readyCount,
    firstClass,
    found: found.map((entry) => entry.provider),
    available,
    unsupported: [...unsupported.values()].sort(byName),
  };
}

/** A CLI the server knows is too old or otherwise broken for T3 Code; Settings updates it. */
export function isBrokenVersion(provider: ServerProvider) {
  return provider.installed && provider.compatibilityAdvisory?.status === "broken";
}

/**
 * The phone pairs with a link from Settings → Sharing & access, so the Phone section shows where
 * that page can create one for the primary computer and show its QR code.
 */
export function welcomeOffersPhone(input: {
  readonly isPrimary: boolean;
  // Write access creates the link; without read access the page does not show its QR code.
  readonly canPair: boolean;
  readonly policy: ManagedPolicySummary | undefined;
}) {
  return (
    input.isPrimary &&
    input.canPair &&
    managedCapabilityDenial(input.policy, "remoteClients") === undefined
  );
}
