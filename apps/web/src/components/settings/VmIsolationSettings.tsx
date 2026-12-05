import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type VmSettings,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, CircleCheckIcon, RefreshCwIcon } from "lucide-react";
import { useRef } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { resolveVmImageStatus, resolveVmUnavailableReason } from "../vmIsolation.logic";
import { Input } from "../ui/input";
import { AdvancedSettings } from "./AdvancedSettings";
import { IntegerSettingField } from "./IntegerSettingField";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { offersVmIsolation, vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

type VmPathKey = "imagesDirectory" | "rootfsPath" | "kernelPath" | "firecrackerPath";
type VmNumberKey = "vcpuCount" | "memoryMib" | "diskGib" | "idleTimeoutMinutes";

function useUpdateVmSettings() {
  const updateSettings = useUpdateScopedSettings();
  return (
    patch: NonNullable<ServerSettingsPatch["vm"]>,
    options?: { readonly onFailed?: () => void },
  ) => updateSettings({ vm: patch }, options);
}

/** A path on the server, typed: a file picker would browse this device, not the server. */
function VmPathRow({
  id,
  settingKey,
  title,
  description,
  inputLabel,
  resetLabel,
}: {
  id: SettingsSearchItemId;
  settingKey: VmPathKey;
  title: string;
  description: string;
  inputLabel: string;
  resetLabel: string;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { targets } = useSettingsScope();
  const value = useScopedSettings((settings) => settings.vm[settingKey]);
  const updateVmSettings = useUpdateVmSettings();
  const edited = useRef(false);
  const draft = useRef("");
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  return (
    <SettingsRow
      {...setting(id)}
      title={title}
      description={description}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      resetAction={
        value !== "" ? (
          <SettingResetButton
            ariaLabel={resetLabel}
            onClick={() => updateVmSettings({ [settingKey]: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${scopeKey}:${value}`}
          size="sm"
          className="w-full @min-[32rem]/settings-row:w-72"
          aria-label={inputLabel}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={gt`Default`}
          defaultValue={value}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const next = event.target.value.trim();
            if (edited.current && next !== value) updateVmSettings({ [settingKey]: next });
            edited.current = false;
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      }
    />
  );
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
  const updateVmSettings = useUpdateVmSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  const statuses = offered.map((environment) => {
    const availability = environment.serverConfig?.vmAvailability;
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      reason: availability ? resolveVmUnavailableReason(availability, m) : null,
      image: availability ? resolveVmImageStatus(availability, m) : null,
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
        {...setting("vm-worktree-means-vm")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`Every new worktree on this server starts as a VM thread, whoever asks for it: this app, the mobile app, agents, workflows and scheduled tasks. A launch fails when the server, project or provider can't run a VM.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={worktreeMeansVm}
            onCheckedChange={(checked) => updateVmSettings({ worktreeMeansVm: Boolean(checked) })}
            aria-label={gt`Start every new worktree as a VM thread`}
          />
        }
      />
      <VmPathRow
        id="vm-images-directory"
        settingKey="imagesDirectory"
        title={gt`Images folder`}
        description={gt`Folder on the server with rootfs.ext4, vmlinux and firecracker. Leave empty to use vm/images in the T3 home folder.`}
        inputLabel={gt`VM images folder`}
        resetLabel={gt`Reset VM images folder to default`}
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
        description={gt`A VM with no agent, terminal or command running stops after this long and keeps its disk. Shorter saves memory; longer starts the next turn sooner.`}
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
      <AdvancedSettings
        targetIds={[
          setting("vm-rootfs-path").id,
          setting("vm-kernel-path").id,
          setting("vm-firecracker-path").id,
        ]}
      >
        <VmPathRow
          id="vm-rootfs-path"
          settingKey="rootfsPath"
          title={gt`Root filesystem image`}
          description={gt`Leave empty to use rootfs.ext4 in the images folder.`}
          inputLabel={gt`VM root filesystem image`}
          resetLabel={gt`Reset VM root filesystem image to default`}
        />
        <VmPathRow
          id="vm-kernel-path"
          settingKey="kernelPath"
          title={gt`Kernel`}
          description={gt`Leave empty to use vmlinux in the images folder.`}
          inputLabel={gt`VM kernel`}
          resetLabel={gt`Reset VM kernel to default`}
        />
        <VmPathRow
          id="vm-firecracker-path"
          settingKey="firecrackerPath"
          title={gt`Firecracker binary`}
          description={gt`Leave empty to use firecracker in the images folder.`}
          inputLabel={gt`Firecracker binary`}
          resetLabel={gt`Reset Firecracker binary to default`}
        />
      </AdvancedSettings>
    </SettingsSection>
  );
}
