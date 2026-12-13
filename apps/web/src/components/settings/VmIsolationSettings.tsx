import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerSettingsPatch,
  type VmSettings,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";

import { APP_BASE_NAME } from "../../branding";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import { hostCommandMachine } from "../HostFolderAccessDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  resolveVmBrokerFix,
  resolveVmImageStatus,
  resolveVmIsolation,
  resolveVmUnavailableReason,
} from "../vmIsolation.logic";
import { IntegerSettingField } from "./IntegerSettingField";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import {
  offersVmIsolation,
  vmSettingsForcedBySandbox,
  vmSettingsReadOnlyReason,
} from "./VmIsolationSettings.logic";
import { VmEditorSshRow } from "./VmEditorSshSettings";
import { VmMcpServersRow } from "./VmMcpServersSettings";

/** Install writes it outside the sandbox; it works after `flatpak uninstall` too (05). */
const VM_SETUP_UNINSTALL_SCRIPT = "~/.local/share/f10code-vm/uninstall";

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

type OfferedEnvironment = ReturnType<typeof useSettingsScope>["connectedEnvironments"][number];

/**
 * The switch that keeps VMs from starting below `isolated`. Turning it on is allowed on any host:
 * VM starts then fail with the isolation section's fix until the host can run them isolated.
 */
function VmRequireIsolationRow({ offered }: { offered: ReadonlyArray<OfferedEnvironment> }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const required = useScopedSettings((settings) => settings.vm.vmRequireIsolation === true);
  const updateVmSettings = useUpdateVmSettings();
  const [confirmingOff, setConfirmingOff] = useState(false);
  // Servers that predate isolation levels have no such setting.
  if (!offered.some((environment) => environment.serverConfig?.vmAvailability?.isolation)) {
    return null;
  }
  return (
    <SettingsRow
      {...setting("vm-require-isolation")}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      description={gt`VMs never run contained, as your user: each runs isolated, as a user ID of its own. Turns on by itself once VMs can run isolated. While it's on and they can't, every VM start fails.`}
      control={
        <>
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={required}
            onCheckedChange={(checked) =>
              checked ? updateVmSettings({ vmRequireIsolation: true }) : setConfirmingOff(true)
            }
            aria-label={gt`Require isolation for VMs`}
          />
          <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Let VMs run contained?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <T>
                    While the host can isolate VMs, they still run isolated. If it can't, new VMs
                    then start contained instead of failing: Firecracker runs as your user, and only
                    its sandbox stands between your files and a guest that escapes the VM.
                  </T>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirmingOff(false);
                    void updateVmSettings({ vmRequireIsolation: false });
                  }}
                >
                  <T>Allow contained VMs</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      }
    />
  );
}

/** Availability is checked when providers are refreshed; this asks for nothing else. */
function VmCheckAgainButton({
  environmentIds,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const [checking, setChecking] = useState(false);
  const checkAgain = async () => {
    setChecking(true);
    // Command results carry failures; none throws.
    await Promise.all(
      environmentIds.map((environmentId) =>
        refreshProviders({ environmentId, input: { modelCatalogOnly: true } }),
      ),
    );
    setChecking(false);
  };
  return (
    <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkAgain()}>
      <T>Check again</T>
    </Button>
  );
}

/**
 * A sandboxed server's way back out of its host setup: the VM helper stops every VM, deletes the
 * VM folder and uninstalls itself. `machine` names where it is installed: null for this computer.
 */
function VmRemoveSetupRow({
  environmentId,
  label,
  machine,
  helperMissing,
}: {
  readonly environmentId: EnvironmentId;
  /** Set when several environments share the page. */
  readonly label: string | null;
  readonly machine: string | null;
  /** The helper doesn't answer, so only its uninstall script on the host can remove what is left. */
  readonly helperMissing: boolean;
}) {
  const gt = useGT();
  const app = APP_BASE_NAME;
  const allowed = useAtomValue(serverEnvironment.removeVmSetup.permissionAtom(environmentId));
  const removeVmSetup = useAtomCommand(serverEnvironment.removeVmSetup);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    setConfirming(false);
    setRemoving(true);
    await removeVmSetup({ environmentId, input: {} });
    setRemoving(false);
  };
  return (
    <SettingsRow
      title={label === null ? gt`Remove VM setup` : gt`Remove VM setup on ${{ label }}`}
      description={
        <T>
          Stops every VM, deletes every VM thread's VM with its data, and uninstalls the VM helper
          from the host. Do this before you uninstall <Var>{app}</Var>. To use VM threads again, run
          the install command again.
        </T>
      }
      control={
        <>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!allowed || removing || helperMissing}
            onClick={() => setConfirming(true)}
          >
            <T>Remove VM setup</T>
          </Button>
          <AlertDialog open={confirming && !helperMissing} onOpenChange={setConfirming}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Remove the VM setup?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {machine === null ? (
                    <T>
                      Every VM stops, and every VM thread's VM is deleted with its disk, saved state
                      and anything not pushed from it, along with the VM image. The VM helper is
                      uninstalled from this computer. Threads stay. To use VM threads again, run the
                      install command again.
                    </T>
                  ) : (
                    <T>
                      Every VM stops, and every VM thread's VM is deleted with its disk, saved state
                      and anything not pushed from it, along with the VM image. The VM helper is
                      uninstalled from <Var>{machine}</Var>. Threads stay. To use VM threads again,
                      run the install command again.
                    </T>
                  )}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button variant="destructive" onClick={() => void remove()}>
                  <T>Remove VM setup</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      }
    >
      {helperMissing ? (
        <div className="space-y-1.5 text-muted-foreground text-sm">
          <p>
            {machine === null ? (
              <T>
                The VM helper doesn't answer, so <Var>{app}</Var> can't remove the VM setup. If it
                was installed, its uninstall script removes what is left: run this in a terminal on
                this computer, outside <Var>{app}</Var>.
              </T>
            ) : (
              <T>
                The VM helper doesn't answer, so <Var>{app}</Var> can't remove the VM setup. If it
                was installed, its uninstall script removes what is left: run this in a terminal on{" "}
                <Var>{machine}</Var>, outside <Var>{app}</Var>.
              </T>
            )}
          </p>
          <CommandBlock command={VM_SETUP_UNINSTALL_SCRIPT} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** How a server runs VM threads. Each project's network access lives on its Projects page. */
export function VmThreadsSettingsPanel() {
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsScopeNotice target="environment">
        {gt`VM settings apply to a whole environment. Choose one to continue.`}
      </SettingsScopeNotice>
    );
  }
  const offered = connectedEnvironments.filter((environment) =>
    offersVmIsolation(environment.serverConfig?.vmAvailability),
  );
  return (
    <SettingsPageContainer>
      {offered.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`This environment can't run VM threads.`}
        </p>
      ) : (
        <VmIsolationSection offered={offered} />
      )}
    </SettingsPageContainer>
  );
}

function VmIsolationSection({ offered }: { offered: ReadonlyArray<OfferedEnvironment> }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const worktreeMeansVm = useScopedSettings((settings) => settings.vm.worktreeMeansVm);
  const vmThreadsOnly = useScopedSettings((settings) => settings.vm.vmThreadsOnly);
  const syncUserConfig = useScopedSettings((settings) => settings.vm.syncUserConfig);
  const updateVmSettings = useUpdateVmSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const sandboxed = offered.filter((environment) => environment.serverConfig?.sandboxMode === true);
  const hostSwitches = !vmSettingsForcedBySandbox(offered);
  const statuses = offered.map((environment) => {
    const availability = environment.serverConfig?.vmAvailability;
    const machine = hostCommandMachine(environment, primaryEnvironmentId);
    const image = availability ? resolveVmImageStatus(availability, m) : null;
    const isolation =
      availability?.isolation === undefined ? null : resolveVmIsolation(availability.isolation, m);
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      // An image no VM can start without is why the server isn't ready.
      reason:
        (availability ? resolveVmUnavailableReason(availability, m) : null) ??
        (image?.blocking === true ? image.message : null) ??
        (isolation?.blocking === true ? isolation.message : null),
      sandboxed: environment.serverConfig?.sandboxMode === true,
      brokerFix: availability ? resolveVmBrokerFix(availability, machine, m) : null,
      image: image?.blocking === true ? null : image,
      imageMissing: availability?.image?.status === "missing",
      isolation,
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
        control={
          // Only a sandboxed server's helper is installed by hand, with nothing else to recheck it.
          statuses.some((status) => status.sandboxed && status.reason !== null) ? (
            <VmCheckAgainButton
              environmentIds={statuses.flatMap((status) =>
                status.sandboxed ? [status.environmentId] : [],
              )}
            />
          ) : null
        }
        status={
          <ul className="space-y-1">
            {statuses.flatMap((status) => [
              <li key={status.environmentId} className="space-y-1.5">
                <div className="flex items-start gap-1.5">
                  {status.reason === null ? (
                    <CircleCheckIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-success"
                    />
                  ) : (
                    <CircleAlertIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-warning"
                    />
                  )}
                  <span className="min-w-0 break-words">
                    {statuses.length > 1 ? `${status.label}: ` : null}
                    {status.reason ?? gt`Ready to run VM threads.`}
                    {status.brokerFix === null ? null : ` ${status.brokerFix.prompt}`}
                  </span>
                </div>
                {status.brokerFix === null ? null : (
                  <CommandBlock command={status.brokerFix.command} wrap />
                )}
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
              status.isolation === null ? null : (
                <li key={`${status.environmentId}:isolation`} className="space-y-1.5">
                  <div className="flex items-start gap-1.5">
                    {status.isolation.blocking ? (
                      <CircleAlertIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-warning"
                      />
                    ) : status.isolation.reason === null ? (
                      <ShieldCheckIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-success"
                      />
                    ) : (
                      <InfoIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      />
                    )}
                    <span className="min-w-0 break-words">
                      {statuses.length > 1 ? `${status.label}: ` : null}
                      {/* Blocking, the availability line above already says VMs can't start. */}
                      {[
                        status.isolation.blocking ? null : status.isolation.message,
                        status.isolation.reason,
                        status.isolation.fixPrompt,
                      ]
                        .filter((part) => part !== null)
                        .join(" ")}
                    </span>
                  </div>
                  {status.isolation.fixCommand === null ? null : (
                    <CommandBlock command={status.isolation.fixCommand} />
                  )}
                </li>
              ),
            ])}
          </ul>
        }
      />
      {hostSwitches ? <VmRequireIsolationRow offered={offered} /> : null}
      {hostSwitches ? (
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
      ) : null}
      {hostSwitches ? (
        <SettingsRow
          {...setting("vm-worktree-means-vm")}
          serverScoped
          settingKeys={["vm"]}
          writeScope={AuthProvidersManageScope}
          description={gt`Every new worktree that apps without VM threads (such as the mobile app), agents, workflows and scheduled tasks ask this server for starts as a VM thread. Worktrees you start here stay on the host unless you choose New VM. A launch fails when the server, project or provider can't run a VM.`}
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
      ) : null}
      <SettingsRow
        {...setting("vm-sync-user-config")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`Claude in VM threads sees your CLAUDE.md, skills and enabled plugins from its instance's config folder, read-only. Never settings.json, which holds hooks, permissions and environment values. The agent can read and send out what these files hold, so turn this off if they hold anything sensitive. Applies the next time a VM starts.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={syncUserConfig}
            onCheckedChange={(checked) => updateVmSettings({ syncUserConfig: Boolean(checked) })}
            aria-label={gt`Give VM threads your Claude config`}
          />
        }
      />
      <VmMcpServersRow />
      <VmEditorSshRow offered={offered} />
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
      {sandboxed.length === 0 ? null : (
        <div id={setting("vm-remove-setup").id}>
          {sandboxed.map((environment) => (
            <VmRemoveSetupRow
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={offered.length > 1 ? environment.label : null}
              machine={hostCommandMachine(environment, primaryEnvironmentId)}
              helperMissing={
                environment.serverConfig?.vmAvailability?.broker?.problem === "missing"
              }
            />
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
