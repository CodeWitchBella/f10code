import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isVmAcpAgent, isVmDriver } from "@t3tools/contracts/vm";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { providerClients } from "./providerClients.ts";
import {
  type ProviderInstanceDescription,
  readProviderConfigText,
} from "./providerInstanceSettings.ts";
import {
  deriveProviderSettingsFields,
  type SettingsFormDefinition,
} from "./providerSettingsForm.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");
const isAcpDriver = (driver: string) => driver === ACP_DRIVER;

/** Whether an instance runs the ACP Registry's own version of an agent that VMs run. */
const runsVmAcpAgent = (config: unknown): boolean =>
  readProviderConfigText(config, "source") !== "local" &&
  isVmAcpAgent(readProviderConfigText(config, "agentId") ?? "");

/**
 * The settings that an instance's page has. What an ACP agent runs in a VM comes from F10 Code alone,
 * so the settings that say how to start one on a host do nothing.
 */
export function vmSettingsForm(
  definition: ProviderClientDefinition,
  config: unknown,
): SettingsFormDefinition {
  const { driverKind, settingsSchema } = definition;
  const { freeModels } = settingsSchema.fields;
  if (!isAcpDriver(driverKind)) return definition;
  return {
    driverKind,
    settingsSchema: Schema.Struct(
      runsVmAcpAgent(config) && freeModels !== undefined ? { freeModels } : {},
    ),
  };
}

/** Whether a registry ID or a command that the user enters can become an agent. In a VM it can't. */
export const offersManualAgents: boolean = false;

/** Whether what starts an instance takes environment variables, which an ACP agent in a VM doesn't. */
export const takesVariables = (driver: string): boolean => !isAcpDriver(driver);

/**
 * What an OpenCode instance's page says when it has saved settings that do nothing in a VM, such as
 * the command and variables of an instance from upstream's T3 Code.
 */
export function ignoredSettingsNote({
  driver,
  config,
  environment = [],
}: Pick<ProviderInstanceConfig, "driver" | "config" | "environment">): string | null {
  if (!isAcpDriver(driver) || !runsVmAcpAgent(config)) return null;
  const { commandArgs } = config as { readonly commandArgs?: unknown };
  return readProviderConfigText(config, "commandPath") !== null ||
    readProviderConfigText(config, "authMethodId") !== null ||
    (readProviderConfigText(config, "distribution") ?? "auto") !== "auto" ||
    (Array.isArray(commandArgs) && commandArgs.length > 0) ||
    environment.length > 0
    ? msg(
        "Some saved settings of this provider aren't used in a VM: its command, sign-in method or environment variables.",
      )
    : null;
}

/** An instance as its page shows it, without the settings that do nothing. */
export function describeInVm(
  description: ProviderInstanceDescription,
  resolve: M = mSource,
): ProviderInstanceDescription {
  const { definition, instance } = description;
  return definition === undefined || !isAcpDriver(definition.driverKind)
    ? description
    : {
        ...description,
        configFields: deriveProviderSettingsFields(
          vmSettingsForm(definition, instance.config),
          instance.config ?? {},
          resolve,
        ),
        hasCommandArguments: false,
      };
}

const FIRST_CLASS_AGENT_DRIVERS: ReadonlySet<string> = new Set(
  providerClients.definitions.flatMap(({ driverKind, acpRegistryAgentIds = [] }) =>
    acpRegistryAgentIds.some(isVmAcpAgent) ? [driverKind] : [],
  ),
);

/** Whether only the ACP Registry's version of a provider runs in VMs, which a list names instead. */
export const isReplacedByAcpAgent = (driver: ProviderClientDefinition["driverKind"]): boolean =>
  isVmDriver(ACP_DRIVER) && FIRST_CLASS_AGENT_DRIVERS.has(driver) && !isVmDriver(driver);

/**
 * Why a VM thread can't use a provider instance, or null when it can. The server refuses the same,
 * and in a VM that several threads share any other instance too, which a thread's shell doesn't say.
 * From its first message its VM is set up for its agent; between that agent's instances it can
 * still change.
 */
export function vmThreadProviderDenial(
  thread: Pick<EnvironmentThreadShell, "isolation" | "modelSelection" | "latestRun" | "itemCount">,
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "supportsVmIsolation">>,
  resolve: M = mSource,
): string | null {
  if (thread.isolation !== "vm") return null;
  const find = (id: ProviderInstanceId) => providers.find((entry) => entry.instanceId === id);
  const next = find(instanceId);
  if (next?.supportsVmIsolation !== true) {
    return resolve(msg("This provider can't run VM threads."));
  }
  const driver = find(thread.modelSelection.instanceId)?.driver;
  const started = thread.latestRun !== null || thread.itemCount > 0;
  return started && driver !== undefined && driver !== next.driver
    ? resolve(
        msg(
          "This thread's VM is set up for its first agent. Start a new thread to use another one.",
        ),
      )
    : null;
}

/** The mode a thread on this instance runs in: the asked one, or the first that the provider has. */
export function instanceRuntimeMode(
  mode: RuntimeMode,
  instanceId: ProviderInstanceId | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "supportedRuntimeModes">>,
): RuntimeMode {
  const supported =
    providers.find((entry) => entry.instanceId === instanceId)?.supportedRuntimeModes ?? [];
  return supported.includes(mode) ? mode : (supported[0] ?? mode);
}

/** What a scheduled task saves as its access: its agent's, and the chosen one if that is another. */
export function taskRuntimeModes(
  chosen: RuntimeMode,
  instanceId: ProviderInstanceId | undefined,
  providers: Parameters<typeof instanceRuntimeMode>[2],
): { readonly runtimeMode: RuntimeMode; readonly chosenRuntimeMode: RuntimeMode | null } {
  const runtimeMode = instanceRuntimeMode(chosen, instanceId, providers);
  return { runtimeMode, chosenRuntimeMode: runtimeMode === chosen ? null : chosen };
}

/** What a scheduled task's form says while the agent's access is not the chosen one. */
export function taskRuntimeModeNotice(
  chosen: RuntimeMode,
  instanceId: ProviderInstanceId | undefined,
  providers: Parameters<typeof instanceRuntimeMode>[2],
  resolve: M = mSource,
): string | null {
  return instanceRuntimeMode(chosen, instanceId, providers) === chosen
    ? null
    : resolve(
        msg(
          "This agent always has Full access in a VM. The access this task had before comes back when you choose an agent that has it.",
        ),
      );
}
