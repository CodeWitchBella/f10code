import {
  AuthProvidersManageScope,
  VM_HOST_NAME_MAX_LENGTH,
  type VmDownloadAccess,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsChips } from "./SettingsChips";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  setVmHost,
  suggestedVmDownload,
  validateVmAllowlistEntry,
  vmHostRows,
} from "@t3tools/client-runtime/vm-access";
import { VmReachMenu } from "../vmAccess/VmReachMenu";
import { vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

/** One choice across both lists: a project that sets either has both. */
const HOST_KEYS = ["vmNetworkAllowlist", "vmNetworkDownloadHosts"] as const;

/**
 * The hosts VM threads may reach, for a project or as an environment's default. Stored with the
 * server's settings, never in t3.json: the agent in the VM can edit and push repository files. A
 * blocked-request notice links here with the host filled in, and adding it still takes a click.
 */
export function VmNetworkAllowlistRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { scope, connectedEnvironments } = useSettingsScope();
  const ofProject = scope.kind === "project" || scope.kind === "checkout";
  const vmNetworkAllowlist = useScopedSettings((settings) => settings.vmNetworkAllowlist);
  const vmNetworkDownloadHosts = useScopedSettings((settings) => settings.vmNetworkDownloadHosts);
  const lists = { vmNetworkAllowlist, vmNetworkDownloadHosts };
  const rows = vmHostRows(lists);
  const mixed = useScopedSettingsMixed(HOST_KEYS);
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
      ? ofProject
        ? gt`This project's checkouts have different allowlists. Pick one checkout to change its allowlist.`
        : gt`These environments have different allowlists. Pick one environment to change its allowlist.`
      : null);
  const validate = (download?: VmDownloadAccess) =>
    validateVmAllowlistEntry(draft, vmNetworkAllowlist, m, {
      downloadHosts: vmNetworkDownloadHosts,
      download,
    });
  const validation = validate();
  const suggestion = suggestedVmDownload(validation.entry);
  const suggested = suggestion === undefined ? null : validate(suggestion).entry;
  const save = (entry: string, reach: "all" | "off" | VmDownloadAccess) =>
    updateSettings(setVmHost(lists, entry, reach));
  const add = (download?: VmDownloadAccess) => {
    const { entry } = validate(download);
    if (entry === null || readOnlyReason !== null) return;
    save(entry, download ?? "all");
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
    <SettingsRow
      {...setting(ofProject ? "vm-network-allowlist" : "vm-default-network-allowlist")}
      title={gt`Network allowlist`}
      description={
        ofProject
          ? gt`Hosts this project's VM threads may reach over HTTPS on port 443. Everything else is blocked. *.example.com allows every name below example.com. Changes apply to running VMs at once.`
          : gt`Hosts VM threads may reach over HTTPS on port 443, unless their project has its own allowlist. Everything else is blocked. *.example.com allows every name below example.com. Changes apply to running VMs at once.`
      }
      serverScoped
      settingKeys={HOST_KEYS}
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
            ) : suggestion !== undefined && suggested !== null && readOnlyReason === null ? (
              <p className="text-xs text-muted-foreground">
                <T>Threads usually only download from this host.</T>{" "}
                <InlineButton onClick={() => add(suggestion)}>
                  <T>Add as download only</T>
                </InlineButton>
              </p>
            ) : validation.heldBy !== undefined ? (
              <p className="text-xs text-muted-foreground">
                {gt`Held to downloads by ${{ host: validation.heldBy }}`}
              </p>
            ) : null}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={validation.entry === null || readOnlyReason !== null}
            onClick={() => add()}
          >
            <PlusIcon />
            <T context="verb, adds a host to the allowlist">Add</T>
          </Button>
        </div>
        {rows.length > 0 ? (
          <SettingsChips.List aria-label={gt`Allowed hosts`}>
            {rows.map(({ entry, download, downloadOnlyBy }) => (
              <SettingsChips.Item key={entry}>
                <span className="min-w-0 truncate font-mono">{entry}</span>
                <span className="ms-auto shrink-0">
                  {downloadOnlyBy === undefined ? (
                    <VmReachMenu
                      entry={entry}
                      download={download}
                      disabled={readOnlyReason !== null}
                      onPick={(next) => save(entry, next)}
                    />
                  ) : (
                    <span className="px-1.5 text-muted-foreground">
                      {gt`Held to downloads by ${{ host: downloadOnlyBy }}`}
                    </span>
                  )}
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={readOnlyReason !== null}
                  aria-label={gt`Remove ${{ host: entry }} from the allowlist`}
                  onClick={() => save(entry, "off")}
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
  );
}
