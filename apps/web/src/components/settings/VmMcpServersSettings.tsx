import {
  AuthProvidersManageScope,
  type EnvironmentId,
  isManagedSettingPath,
  type McpServerConfig,
  mcpServerTransportSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { vmMcpServerChoices, withVmThreads } from "./VmIsolationSettings.logic";

/**
 * The environment's stdio MCP servers VM threads may use. Each is off until switched on: T3 runs
 * it on the host with its command and secrets, so it is a way out of the VM.
 */
export function VmMcpServersRow() {
  const { environment } = useSettingsScope();
  if (environment === null) return null;
  return (
    <VmMcpServersList key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function VmMcpServersList({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const servers = vmMcpServerChoices(settings?.mcpServers ?? {});

  const toggle = async (name: string, config: McpServerConfig, on: boolean) => {
    const result = await save({
      environmentId,
      input: { patch: { mcpServers: { [name]: withVmThreads(config, on) } } },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't change ${{ server: name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  return (
    <SettingsRow
      {...setting("vm-mcp-servers")}
      serverScoped
      settingKeys={["mcpServers"]}
      writeScope={AuthProvidersManageScope}
      description={gt`MCP servers VM threads may use. Each runs on this host with its command and secrets, as a separate process for every VM thread that uses it, and the VM sees only its tools. Each one is a way out of the VM: the agent can call any of its tools with your credentials. Only servers that run a command can be used. Turning one on applies from a thread's next turn, turning it off at once.`}
      status={
        servers.length === 0
          ? gt`This environment has no MCP servers that run a command. Add one under Tools.`
          : null
      }
    >
      {servers.length === 0 ? null : (
        <ul className="mt-1 max-w-2xl divide-y divide-border pb-3.5">
          {servers.map(({ name, config }) => (
            <li key={name} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{name}</div>
                <div className="truncate font-mono text-xs text-muted-foreground">
                  {mcpServerTransportSummary(config.transport)}
                </div>
              </div>
              <Switch
                checked={config.vmThreads === true}
                disabled={!canManage || isManagedSettingPath(policy, `mcpServers.${name}`)}
                onCheckedChange={(checked) => void toggle(name, config, Boolean(checked))}
                aria-label={gt`Available in VM threads: ${{ server: name }}`}
              />
            </li>
          ))}
        </ul>
      )}
    </SettingsRow>
  );
}
