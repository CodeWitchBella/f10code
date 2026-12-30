import { resolveAccessEnvironmentId } from "@t3tools/client-runtime/environment-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { type M, msg, useMessages } from "gt-react";

import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";

type LabelledEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label" | "displayUrl">;

/**
 * Names an environment among others. An encrypted-only one has no address to tell it apart from a
 * namesake, such as the same machine's own entry, so this says how it connects, not its raw id.
 */
export function accessEnvironmentLabel(
  environment: LabelledEnvironment,
  environments: ReadonlyArray<LabelledEnvironment>,
  m: M,
): string {
  const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
  if (!secondary) return primary;
  const encryptedNamesake = environments.some(
    (other) =>
      other.environmentId !== environment.environmentId &&
      other.label === environment.label &&
      other.displayUrl === null,
  );
  return environment.displayUrl === null && !encryptedNamesake
    ? `${primary} · ${m(msg("end-to-end encrypted"))}`
    : `${primary} · ${secondary}`;
}

/**
 * The environments Sharing & access manages, the one `requested` resolves to, and its name.
 * The MCP wizard uses the same, so both name an environment alike. A desktop-local WSL backend
 * runs its own server with its own access, so it is a candidate too.
 */
export function useAccessEnvironment(requested: EnvironmentId | null) {
  const m = useMessages();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const candidates = environments.filter(
    (environment) =>
      environment.environmentId === primaryEnvironmentId ||
      environment.environmentId === requested ||
      environment.entry.enabled,
  );
  const environmentId = resolveAccessEnvironmentId({
    primaryEnvironmentId,
    environments: candidates.map((environment) => ({
      environmentId: environment.environmentId,
      connected: environment.connection.phase === "connected",
    })),
    selected: requested,
  });
  const environment =
    candidates.find((candidate) => candidate.environmentId === environmentId) ?? null;
  return {
    candidates,
    environment,
    label: environment ? accessEnvironmentLabel(environment, candidates, m) : null,
  };
}
