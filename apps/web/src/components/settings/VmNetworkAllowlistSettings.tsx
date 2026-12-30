import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { VM_HOST_NAME_MAX_LENGTH, type VmDownloadAccess } from "@t3tools/contracts/vm";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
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
  type VmPickedReach,
  vmHostRows,
  vmHostToAdd,
} from "@t3tools/client-runtime/vm-access";
import { VmReachMenu } from "../vmAccess/VmReachMenu";
import { vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

const HOST_KEYS = ["vmNetworkAllowlist"] as const;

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
  const rows = vmHostRows(vmNetworkAllowlist);
  const mixed = useScopedSettingsMixed(HOST_KEYS);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const prefill = useSearch({ strict: false, select: (search) => search.vmAllowHost });
  const [draft, setDraft] = useState(prefill ?? "");
  const [picked, setPicked] = useState<VmPickedReach | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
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
  const adding = vmHostToAdd(draft, picked, rows, m);
  const save = (entry: string, reach: "all" | "off" | VmDownloadAccess) =>
    updateSettings({ vmNetworkAllowlist: setVmHost(vmNetworkAllowlist, entry, reach) });
  const add = () => {
    if (adding.entry === null || readOnlyReason !== null) return;
    save(adding.entry, adding.download ?? "all");
    setDraft("");
    setPicked(null);
    // The Add button goes away. On a touch screen, focus would open the keyboard again.
    if (!window.matchMedia("(pointer: coarse)").matches) inputRef.current?.focus();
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
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-56 space-y-1">
            <Input
              ref={inputRef}
              size="sm"
              value={draft}
              maxLength={VM_HOST_NAME_MAX_LENGTH}
              autoCapitalize="none"
              spellCheck={false}
              disabled={readOnlyReason !== null}
              placeholder={gt`registry.npmjs.org or *.example.com`}
              aria-label={gt`Host to allow`}
              aria-invalid={adding.error !== null}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key !== "Enter") return;
                event.preventDefault();
                add();
              }}
            />
            {adding.error ? <p className="text-xs text-destructive">{adding.error}</p> : null}
          </div>
          {adding.addable && readOnlyReason === null ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <VmReachMenu
                field
                entry={adding.host}
                download={adding.download}
                onPick={(next) => setPicked({ entry: adding.host, next })}
              />
              <div className="ms-auto">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={adding.entry === null}
                  onClick={add}
                >
                  <PlusIcon />
                  <T context="verb, adds a host to the allowlist">Add</T>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
        {rows.length > 0 ? (
          <SettingsChips.List aria-label={gt`Allowed hosts`}>
            {rows.map(({ entry, download }) => (
              <SettingsChips.Item key={entry}>
                <span className="min-w-0 truncate font-mono">{entry}</span>
                <span className="ms-auto shrink-0">
                  <VmReachMenu
                    entry={entry}
                    download={download}
                    disabled={readOnlyReason !== null}
                    onPick={(next) => save(entry, next)}
                  />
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
