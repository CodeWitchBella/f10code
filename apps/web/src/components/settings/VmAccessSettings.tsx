import { VM_READING_ENFORCED } from "@t3tools/client-runtime/vm-access";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import type { EnvironmentPresentation } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { VmForgeAccessSelect } from "./VmForgeAccessSelect";
import { offersVmIsolation, vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";
import { VmMcpServersRow } from "./VmMcpServersSettings";
import { VmNetworkAllowlistRow } from "./VmNetworkAllowlistSettings";
import { VmNetworkCredentialsRow } from "./VmNetworkCredentialsSettings";
import { VmSetupScriptRow } from "./VmSetupScriptSettings";
import { VmTaskLimitRows } from "./VmTaskLimitSettings";

/** What VM threads may reach while neither their project nor the thread says otherwise. */
export function VmAccessDefaultsSection({
  offered,
}: {
  readonly offered: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  return (
    <SettingsSection
      title={gt({ context: "noun, what a VM may reach" })`Access`}
      description={gt`What VM threads may reach. A project can have its own in Projects, and a thread in the Access menu of its composer. Agents can't change it.`}
    >
      <VmForgeAndReadingRows />
      <VmNetworkAllowlistRow />
      <VmNetworkCredentialsRow />
      <VmMcpServersRow offered={offered} />
    </SettingsSection>
  );
}

/** How much a VM's agents may start by themselves. */
export function VmTaskLimitsSection() {
  const gt = useGT();
  return (
    <SettingsSection
      title={gt`Delegated tasks in VMs`}
      description={gt`An agent in a VM can hand work to other agents, in that VM or in new ones. Agents can't change these limits.`}
    >
      <VmTaskLimitRows />
    </SettingsSection>
  );
}

/** A project's own access for its VM threads, and what their VMs have installed. */
export function ProjectVmSettings() {
  const gt = useGT();
  const navigate = useNavigate();
  const scope = useOptionalSettingsScope();
  if (
    !scope?.connectedEnvironments.some((environment) =>
      offersVmIsolation(environment.serverConfig?.vmAvailability),
    )
  ) {
    return null;
  }
  return (
    <>
      <SettingsSection
        title={gt`VM access`}
        description={gt`What this project's VM threads may reach. A thread can have its own in the Access menu of its composer. Agents can't change it.`}
      >
        <VmForgeAndReadingRows />
        <VmNetworkAllowlistRow />
        <VmNetworkCredentialsRow />
        <SettingsRow
          title={gt`MCP servers`}
          description={gt`Allowed for the whole environment. A thread can turn them off in its Access menu.`}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigate({
                  to: "/settings/vm-threads",
                  search: ({ machine }) => ({ project: undefined, machine, checkout: undefined }),
                  hash: "vm-mcp-servers",
                })
              }
            >
              <T>Choose servers</T>
            </Button>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`VM threads`}>
        <VmSetupScriptRow />
      </SettingsSection>
      <VmTaskLimitsSection />
    </>
  );
}

function VmForgeAndReadingRows() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const ofProject = scope.kind === "project" || scope.kind === "checkout";
  const forge = useScopedSettings((settings) => settings.vmForgeAccess);
  const readable = useScopedSettings((settings) => settings.vmReadableProjects);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  // A project's id means something on its own machine only.
  const environmentId =
    connectedEnvironments.length === 1 ? connectedEnvironments[0]!.environmentId : null;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);

  return (
    <>
      <SettingsRow
        {...setting(ofProject ? "vm-forge-access" : "vm-default-forge-access")}
        title={gt`Forge`}
        description={gt`What agents in VM threads may do with their project's pull requests and CI logs on GitHub. They use your account, so a pull request they open is yours.`}
        serverScoped
        settingKeys={["vmForgeAccess"]}
        writeScope={AuthProvidersManageScope}
        status={readOnlyReason}
        control={
          <VmForgeAccessSelect
            value={forge}
            disabled={readOnlyReason !== null}
            onChange={(vmForgeAccess) => updateSettings({ vmForgeAccess })}
          />
        }
      />
      {VM_READING_ENFORCED ? (
        <SettingsRow
          {...setting(ofProject ? "vm-readable-projects" : "vm-default-readable-projects")}
          title={gt`Can read`}
          description={gt`Projects whose VM threads an agent in a VM may read. Threads you hand over to it can always be read.`}
          serverScoped
          settingKeys={["vmReadableProjects"]}
          writeScope={AuthProvidersManageScope}
          status={
            readOnlyReason ??
            (environmentId === null ? gt`Pick one environment to choose its projects.` : null)
          }
        >
          {projects.length === 0 ? null : (
            <ul className="mt-2 max-h-64 max-w-2xl divide-y divide-border overflow-y-auto pb-2">
              {projects.map((project) => (
                <li key={project.id} className="flex items-center gap-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-sm">{project.title}</span>
                  <Switch
                    size="sm"
                    checked={readable.includes(project.id)}
                    disabled={readOnlyReason !== null}
                    aria-label={gt`Can read ${{ project: project.title }}`}
                    onCheckedChange={(checked) =>
                      updateSettings({
                        vmReadableProjects: checked
                          ? [...readable, project.id]
                          : readable.filter((id) => id !== project.id),
                      })
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </SettingsRow>
      ) : null}
    </>
  );
}
