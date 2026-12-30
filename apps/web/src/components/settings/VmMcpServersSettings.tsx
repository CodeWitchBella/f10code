import { type McpServerConfig, mcpServerTransportSummary } from "@t3tools/contracts/agentTools";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useGT, useMessages } from "gt-react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { vmMcpServerChoices, withVmThreads } from "./VmIsolationSettings.logic";

/**
 * The environment's stdio MCP servers VM threads may use. Each is off until switched on: T3 runs
 * it on the host with its command and secrets, so it is a way out of the VM.
 */
export function VmMcpServersRow({
  offered,
}: {
  readonly offered: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const listed = offered
    .map(({ environmentId, label, serverConfig }) => ({
      environmentId,
      label,
      servers: vmMcpServerChoices(serverConfig?.settings.mcpServers ?? {}),
    }))
    .filter(({ servers }) => servers.length > 0);
  return (
    <SettingsRow
      // Not `serverScoped`: that locks every machine's switches when one of them refuses changes.
      {...setting("vm-mcp-servers")}
      description={gt`MCP servers VM threads may use. Each runs on this host with its command and secrets, as a separate process for every VM thread that uses it, and the VM sees only its tools. Each one is a way out of the VM: the agent can call any of its tools with your credentials. Only servers that run a command can be used. Turning one on applies from a thread's next turn, turning it off at once.`}
      status={
        listed.length > 0
          ? null
          : offered.length > 1
            ? gt`These environments have no MCP servers that run a command. Add one under Tools.`
            : gt`This environment has no MCP servers that run a command. Add one under Tools.`
      }
    >
      {listed.map(({ environmentId, label, servers }) => (
        <VmMcpServersList
          key={environmentId}
          environmentId={environmentId}
          label={offered.length > 1 ? label : null}
          servers={servers}
        />
      ))}
    </SettingsRow>
  );
}

function VmMcpServersList({
  environmentId,
  label,
  servers,
}: {
  readonly environmentId: EnvironmentId;
  /** Set when several environments share the page. */
  readonly label: string | null;
  readonly servers: ReturnType<typeof vmMcpServerChoices>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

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
    <div className="mt-1 max-w-2xl pb-3.5">
      {label === null ? null : (
        <div className="pt-1 text-xs font-medium text-muted-foreground">{label}</div>
      )}
      <ul {...(label === null ? {} : { "aria-label": label })} className="divide-y divide-border">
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
    </div>
  );
}
