import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type VmSettings,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, RefreshCwIcon } from "lucide-react";

import { useEnvironmentsWithScope } from "../../state/session";
import { resolveVmImageStatus, resolveVmUnavailableReason } from "../vmIsolation.logic";
import { IntegerSettingField } from "./IntegerSettingField";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { offersVmIsolation, vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

type VmNumberKey = "vcpuCount" | "memoryMib" | "diskGib" | "idleTimeoutMinutes";

function useUpdateVmSettings() {
  const updateSettings = useUpdateScopedSettings();
  return (
    patch: NonNullable<ServerSettingsPatch["vm"]>,
    options?: { readonly onFailed?: () => void },
  ) => updateSettings({ vm: patch }, options);
}

function VmNumberRow({
  id,
  settingKey,
  title,
  description,
  unit,
  labels,
  resetLabel,
  min,
  max,
  step,
}: {
  id: SettingsSearchItemId;
  settingKey: VmNumberKey;
  title: string;
  description: string;
  unit: string;
  labels: { readonly decrease: string; readonly input: string; readonly increase: string };
  resetLabel: string;
  min: number;
  max: number;
  step: number;
}) {
  const setting = useSearchableSetting();
  const value = useScopedSettings((settings) => settings.vm[settingKey]);
  const updateVmSettings = useUpdateVmSettings();
  const defaultValue: VmSettings[VmNumberKey] = DEFAULT_SERVER_SETTINGS.vm[settingKey];
  return (
    <SettingsRow
      {...setting(id)}
      title={title}
      description={description}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      resetAction={
        value !== defaultValue ? (
          <SettingResetButton
            ariaLabel={resetLabel}
            onClick={() => updateVmSettings({ [settingKey]: defaultValue })}
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-2">
          <IntegerSettingField
            labels={labels}
            value={value}
            min={min}
            max={max}
            step={step}
            onCommit={(next, options) => updateVmSettings({ [settingKey]: next }, options)}
          />
          <span className="text-xs text-muted-foreground">{unit}</span>
        </div>
      }
    />
  );
}

/** How this server runs VM threads. Hidden where a server can never run one. */
export function VmIsolationSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const offered = connectedEnvironments.filter((environment) =>
    offersVmIsolation(environment.serverConfig?.vmAvailability),
  );
  return offered.length === 0 ? null : <VmIsolationSection offered={offered} />;
}

function VmIsolationSection({
  offered,
}: {
  offered: ReadonlyArray<ReturnType<typeof useSettingsScope>["connectedEnvironments"][number]>;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const worktreeMeansVm = useScopedSettings((settings) => settings.vm.worktreeMeansVm);
  const vmThreadsOnly = useScopedSettings((settings) => settings.vm.vmThreadsOnly);
  const updateVmSettings = useUpdateVmSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  const statuses = offered.map((environment) => {
    const availability = environment.serverConfig?.vmAvailability;
    const image = availability ? resolveVmImageStatus(availability, m) : null;
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      // An image no VM can start without is why the server isn't ready.
      reason:
        (availability ? resolveVmUnavailableReason(availability, m) : null) ??
        (image?.blocking === true ? image.message : null),
      image: image?.blocking === true ? null : image,
      imageMissing: availability?.image?.status === "missing",
    };
  });

  return (
    <SettingsSection {...setting("vm-isolation")}>
      {readOnlyReason ? (
        <p className="px-3 py-2 text-sm text-muted-foreground sm:px-4">{readOnlyReason}</p>
      ) : null}
      <SettingsRow
        title={gt`Availability`}
        description={gt`Whether this server can start VM threads now. It checks again after a settings change, when an app connects, and when providers are refreshed.`}
        status={
          <ul className="space-y-1">
            {statuses.flatMap((status) => [
              <li key={status.environmentId} className="flex items-start gap-1.5">
                {status.reason === null ? (
                  <CircleCheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                ) : (
                  <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
                )}
                <span className="min-w-0 break-words">
                  {statuses.length > 1 ? `${status.label}: ` : null}
                  {status.reason ?? gt`Ready to run VM threads.`}
                </span>
              </li>,
              status.image === null ? null : (
                <li key={`${status.environmentId}:image`} className="flex items-start gap-1.5">
                  {status.image.problem ? (
                    <CircleAlertIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-warning"
                    />
                  ) : status.imageMissing ? (
                    <InfoIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : (
                    <RefreshCwIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="min-w-0 break-words">
                    {statuses.length > 1 ? `${status.label}: ` : null}
                    {status.image.message}
                  </span>
                </li>
              ),
            ])}
          </ul>
        }
      />
      <SettingsRow
        {...setting("vm-threads-only")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`No agent on this server runs outside a VM, whoever starts it: this app, the mobile app, agents, workflows and scheduled tasks. New worktrees start as VM threads, threads in the project folder or a host worktree can't send messages, and a launch fails when the server, project or provider can't run a VM.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={vmThreadsOnly}
            onCheckedChange={(checked) => updateVmSettings({ vmThreadsOnly: Boolean(checked) })}
            aria-label={gt`Run agents only in VM threads`}
          />
        }
      />
      <SettingsRow
        {...setting("vm-worktree-means-vm")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`Every new worktree on this server starts as a VM thread, whoever asks for it: this app, the mobile app, agents, workflows and scheduled tasks. A launch fails when the server, project or provider can't run a VM.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={worktreeMeansVm || vmThreadsOnly}
            disabled={vmThreadsOnly}
            onCheckedChange={(checked) => updateVmSettings({ worktreeMeansVm: Boolean(checked) })}
            aria-label={gt`Start every new worktree as a VM thread`}
          />
        }
      />
      <VmNumberRow
        id="vm-vcpus"
        settingKey="vcpuCount"
        title={gt`vCPUs`}
        description={gt`Virtual CPUs for each VM. Applies the next time a VM starts.`}
        unit={gt`vCPUs`}
        labels={{
          decrease: gt`Decrease VM vCPUs`,
          input: gt`VM vCPUs`,
          increase: gt`Increase VM vCPUs`,
        }}
        resetLabel={gt`Reset VM vCPUs to default`}
        min={1}
        max={64}
        step={1}
      />
      <VmNumberRow
        id="vm-memory"
        settingKey="memoryMib"
        title={gt`Memory`}
        description={gt`Memory for each VM. Applies the next time a VM starts.`}
        unit="MiB"
        labels={{
          decrease: gt`Decrease VM memory`,
          input: gt`VM memory in MiB`,
          increase: gt`Increase VM memory`,
        }}
        resetLabel={gt`Reset VM memory to default`}
        min={512}
        max={1_048_576}
        step={512}
      />
      <VmNumberRow
        id="vm-disk"
        settingKey="diskGib"
        title={gt`Disk size`}
        description={gt`Size of a new VM's disk. Existing VMs keep theirs until you delete them.`}
        unit="GiB"
        labels={{
          decrease: gt`Decrease VM disk size`,
          input: gt`VM disk size in GiB`,
          increase: gt`Increase VM disk size`,
        }}
        resetLabel={gt`Reset VM disk size to default`}
        min={1}
        max={16_384}
        step={1}
      />
      <VmNumberRow
        id="vm-idle-timeout"
        settingKey="idleTimeoutMinutes"
        title={gt`Idle timeout`}
        description={gt`A VM with no agent, terminal or command running is saved and stops after this long. Shorter frees its memory sooner.`}
        unit={gt`minutes`}
        labels={{
          decrease: gt`Decrease VM idle timeout`,
          input: gt`VM idle timeout in minutes`,
          increase: gt`Increase VM idle timeout`,
        }}
        resetLabel={gt`Reset VM idle timeout to default`}
        min={1}
        max={10_080}
        step={1}
      />
    </SettingsSection>
  );
}
