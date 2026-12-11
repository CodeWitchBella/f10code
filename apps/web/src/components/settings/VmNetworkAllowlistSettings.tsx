import { AuthProvidersManageScope, VM_HOST_NAME_MAX_LENGTH } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { SettingsChips } from "./SettingsChips";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { VmNetworkCredentialsRow } from "./VmNetworkCredentialsSettings";
import { VmSetupScriptRow } from "./VmSetupScriptSettings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  offersVmIsolation,
  validateVmAllowlistEntry,
  vmSettingsReadOnlyReason,
} from "./VmIsolationSettings.logic";

/**
 * The hosts a project's VM threads may reach. Stored with the server's settings, never in
 * t3.json: the agent in the VM can edit and push repository files. A blocked-request notice links
 * here with the host filled in, and adding it still takes a click.
 */
export function VmNetworkAllowlistSettings() {
  const scope = useOptionalSettingsScope();
  if (
    !scope?.connectedEnvironments.some((environment) =>
      offersVmIsolation(environment.serverConfig?.vmAvailability),
    )
  ) {
    return null;
  }
  return <VmNetworkAllowlistSection />;
}

function VmNetworkAllowlistSection() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { connectedEnvironments } = useSettingsScope();
  const entries = useScopedSettings((settings) => settings.vmNetworkAllowlist);
  const mixed = useScopedSettingsMixed(["vmNetworkAllowlist"]);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const prefill = useSearch({ strict: false, select: (search) => search.vmAllowHost });
  const [draft, setDraft] = useState(prefill ?? "");
  const [seenPrefill, setSeenPrefill] = useState(prefill);
  if (seenPrefill !== prefill) {
    setSeenPrefill(prefill);
    if (prefill !== undefined) setDraft(prefill);
  }
  const readOnlyReason =
    vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m) ??
    (mixed
      ? gt`This project's checkouts have different allowlists. Pick one checkout to change its allowlist.`
      : null);
  const validation = validateVmAllowlistEntry(draft, entries, m);
  const save = (next: ReadonlyArray<string>) => updateSettings({ vmNetworkAllowlist: [...next] });
  const add = () => {
    if (validation.entry === null || readOnlyReason !== null) return;
    save([...entries, validation.entry]);
    setDraft("");
    if (prefill === undefined) return;
    // The link's host is used up; a reload should not offer it again.
    void navigate({
      to: "/settings/projects",
      search: (current) => ({ ...current, vmAllowHost: undefined }),
      replace: true,
      resetScroll: false,
    });
  };

  return (
    <SettingsSection title={gt`VM threads`}>
      <SettingsRow
        {...setting("vm-network-allowlist")}
        title={gt`Network allowlist`}
        description={gt`Hosts this project's VM threads may reach over HTTPS on port 443. Everything else is blocked. *.example.com allows every name below example.com. Changes apply to the next request.`}
        serverScoped
        settingKeys={["vmNetworkAllowlist"]}
        writeScope={AuthProvidersManageScope}
        status={readOnlyReason}
      >
        <div className="mt-3 pb-2">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <Input
                size="sm"
                value={draft}
                maxLength={VM_HOST_NAME_MAX_LENGTH}
                autoCapitalize="none"
                spellCheck={false}
                disabled={readOnlyReason !== null}
                placeholder={gt`registry.npmjs.org or *.example.com`}
                aria-label={gt`Host to allow`}
                aria-invalid={validation.error !== null}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  add();
                }}
              />
              {validation.error ? (
                <p className="text-xs text-destructive">{validation.error}</p>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={validation.entry === null || readOnlyReason !== null}
              onClick={add}
            >
              <PlusIcon />
              <T context="verb, adds a host to the allowlist">Add</T>
            </Button>
          </div>
          {entries.length > 0 ? (
            <SettingsChips.List aria-label={gt`Allowed hosts`}>
              {entries.map((entry) => (
                <SettingsChips.Item key={entry} className="font-mono">
                  <span className="min-w-0 truncate">{entry}</span>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="ms-auto"
                    disabled={readOnlyReason !== null}
                    aria-label={gt`Remove ${{ host: entry }} from the allowlist`}
                    onClick={() => save(entries.filter((candidate) => candidate !== entry))}
                  >
                    <XIcon />
                  </Button>
                </SettingsChips.Item>
              ))}
            </SettingsChips.List>
          ) : (
            <p className="mt-2.5 text-xs text-muted-foreground">
              <T>
                No hosts allowed. VM threads reach only their provider, the project's Git repository
                and T3 Code.
              </T>
            </p>
          )}
        </div>
      </SettingsRow>
      <VmNetworkCredentialsRow />
      <VmSetupScriptRow />
    </SettingsSection>
  );
}
