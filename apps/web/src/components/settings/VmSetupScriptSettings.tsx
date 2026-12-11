import { AuthProvidersManageScope, VM_SETUP_SCRIPT_MAX_LENGTH } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

/**
 * Commands a project's VM layer build runs as root, after the repository's own script. Stored with
 * the server's settings, never in t3.json: the agent in the VM can edit and push repository files.
 */
export function VmSetupScriptRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments, targets } = useSettingsScope();
  const script = useScopedSettings((settings) => settings.vmSetupScript);
  const mixed = useScopedSettingsMixed(["vmSetupScript"]);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const edited = useRef(false);
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);

  return (
    <SettingsRow
      {...setting("vm-setup-script")}
      title={gt({ context: "noun, commands that install a project's tools" })`Setup`}
      description={gt`Shell commands that install what this project's VM threads need, such as toolchains. They run as root in a VM over the VM image, after the .f10/vm-setup.sh committed on the project folder's checked-out branch, with this project's network allowlist. VM threads started after a change, or after a VM image update, get the new result.`}
      serverScoped
      settingKeys={["vmSetupScript"]}
      writeScope={AuthProvidersManageScope}
      status={readOnlyReason}
      resetAction={
        readOnlyReason === null && (mixed || script !== "") ? (
          <SettingResetButton
            ariaLabel={gt`Clear the VM setup`}
            onClick={() => updateSettings({ vmSetupScript: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${mixed}:${script}`}
          aria-label={gt`VM setup commands`}
          rows={5}
          spellCheck={false}
          maxLength={VM_SETUP_SCRIPT_MAX_LENGTH}
          disabled={readOnlyReason !== null}
          defaultValue={mixed ? "" : script}
          placeholder={
            mixed
              ? gt`Mixed. Enter commands to apply to all selected targets.`
              : // oxlint-disable-next-line t3code/no-untranslated-copy -- a shell command
                "apt-get update && apt-get install -y build-essential"
          }
          onChange={() => {
            edited.current = true;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== script)) {
              updateSettings({ vmSetupScript: value });
            }
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}
