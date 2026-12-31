import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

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
