import {
  VM_CREDENTIAL_KIND_LABELS,
  type VmCredentialKind,
  vmCredentialKind,
} from "@t3tools/client-runtime/vm-access";
import { AuthProvidersManageScope, VM_HOST_NAME_MAX_LENGTH } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SecretInput } from "./SecretInput";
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
  validateVmCredentialDraft,
  vmCredentialHostAllowed,
  vmSettingsReadOnlyReason,
} from "./VmIsolationSettings.logic";

const KINDS = Object.keys(VM_CREDENTIAL_KIND_LABELS) as ReadonlyArray<VmCredentialKind>;

/**
 * Credentials T3 Code's proxy adds to a host's requests from VM threads, such as a
 * private package index's token. The guest never holds them; the secret goes to the host's store.
 */
export function VmNetworkCredentialsRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const ofProject = scope.kind === "project" || scope.kind === "checkout";
  const credentials = useScopedSettings((settings) => settings.vmNetworkCredentials);
  const allowlist = useScopedSettings((settings) => settings.vmNetworkAllowlist);
  const downloadHosts = useScopedSettings((settings) => settings.vmNetworkDownloadHosts);
  const allowed = [...allowlist, ...downloadHosts.map((entry) => entry.host)];
  const mixed = useScopedSettingsMixed(["vmNetworkCredentials"]);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const [kind, setKind] = useState<VmCredentialKind>("pypi");
  const [host, setHost] = useState("");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const readOnlyReason =
    vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m) ??
    (mixed
      ? ofProject
        ? gt`This project's checkouts have different credentials. Pick one checkout to change them.`
        : gt`These environments have different credentials. Pick one environment to change them.`
      : null);
  const validation = validateVmCredentialDraft({ kind, host, name, value }, m);
  const add = () => {
    if (validation.host === null || readOnlyReason !== null) return;
    updateSettings({
      vmNetworkCredentials: { ...credentials, [validation.host]: validation.credential },
    });
    setHost("");
    setName("");
    setValue("");
  };
  const remove = (removed: string) =>
    updateSettings({
      vmNetworkCredentials: Object.fromEntries(
        Object.entries(credentials).filter(([candidate]) => candidate !== removed),
      ),
    });
  const disabled = readOnlyReason !== null;
  const submitOnEnter = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== "Enter") return;
    event.preventDefault();
    add();
  };
  const entries = Object.entries(credentials);

  return (
    <SettingsRow
      {...setting(ofProject ? "vm-network-credentials" : "vm-default-network-credentials")}
      title={gt`Network credentials`}
      description={
        ofProject
          ? gt`Sent with every request this project's VM threads make to the host. The first change here copies the environment's credentials to the project: removing or renewing one there no longer changes it here. T3 Code adds them outside the VM, so the agent never sees them, unless the host echoes requests back as some debugging endpoints do. Add them only for hosts you trust, and prefer narrowly scoped tokens. The host must also be on the allowlist. Adding a host again replaces its credential.`
          : gt`Sent with every request VM threads make to the host, unless their project has its own credentials. T3 Code adds them outside the VM, so the agent never sees them, unless the host echoes requests back as some debugging endpoints do. Add them only for hosts you trust, and prefer narrowly scoped tokens. The host must also be on the allowlist. Adding a host again replaces its credential.`
      }
      serverScoped
      settingKeys={["vmNetworkCredentials"]}
      writeScope={AuthProvidersManageScope}
      status={readOnlyReason}
    >
      <div className="mt-3 space-y-2 pb-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Input
            size="sm"
            value={host}
            maxLength={VM_HOST_NAME_MAX_LENGTH}
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            placeholder={gt`pypi.example.com or *.example.com`}
            aria-label={gt`Host`}
            onChange={(event) => setHost(event.target.value)}
            onKeyDown={submitOnEnter}
          />
          <Select
            value={kind}
            disabled={disabled}
            onValueChange={(next) => setKind(next as VmCredentialKind)}
          >
            <SelectTrigger size="sm" className="w-full" aria-label={gt`Credential type`}>
              <SelectValue>{m(VM_CREDENTIAL_KIND_LABELS[kind])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {KINDS.map((option) => (
                <SelectItem key={option} hideIndicator value={option}>
                  {m(VM_CREDENTIAL_KIND_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {kind === "basic" || kind === "header" ? (
            <Input
              size="sm"
              value={name}
              autoCapitalize="none"
              spellCheck={false}
              disabled={disabled}
              placeholder={kind === "basic" ? gt`User name` : gt`Header name, e.g. PRIVATE-TOKEN`}
              aria-label={kind === "basic" ? gt`User name` : gt`Header name`}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={submitOnEnter}
            />
          ) : null}
          <SecretInput
            size="sm"
            value={value}
            disabled={disabled}
            placeholder={
              kind === "pypi"
                ? gt`pypi-… token`
                : kind === "basic"
                  ? gt`Password`
                  : kind === "header"
                    ? gt`Header value`
                    : gt`Token`
            }
            aria-label={gt`Secret`}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={submitOnEnter}
          />
        </div>
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 text-xs text-destructive">{validation.error}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={validation.host === null || disabled}
            aria-label={gt`Add credential`}
            onClick={add}
          >
            <PlusIcon />
            <T context="verb, saves a credential for a host">Add</T>
          </Button>
        </div>
        {entries.length > 0 ? (
          <SettingsChips.List aria-label={gt`Hosts with credentials`}>
            {entries.map(([entryHost, credential]) => {
              const entryKind = vmCredentialKind(credential);
              const detail =
                entryKind === "basic" || entryKind === "header"
                  ? `${m(VM_CREDENTIAL_KIND_LABELS[entryKind])} · ${credential.name ?? ""}`
                  : m(VM_CREDENTIAL_KIND_LABELS[entryKind]);
              return (
                <SettingsChips.Item key={entryHost}>
                  <span className="min-w-0 truncate font-mono">{entryHost}</span>
                  <span className="shrink-0 text-muted-foreground">{detail}</span>
                  {vmCredentialHostAllowed(entryHost, allowed) ? null : (
                    <span className="shrink-0 text-warning-foreground">
                      <T>Not on the allowlist</T>
                    </span>
                  )}
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="ms-auto"
                    disabled={disabled}
                    aria-label={gt`Remove the credential for ${{ host: entryHost }}`}
                    onClick={() => remove(entryHost)}
                  >
                    <XIcon />
                  </Button>
                </SettingsChips.Item>
              );
            })}
          </SettingsChips.List>
        ) : (
          <p className="mt-2.5 text-xs text-muted-foreground">
            <T>No credentials. Requests leave the VM with only what the agent sends.</T>
          </p>
        )}
      </div>
    </SettingsRow>
  );
}
