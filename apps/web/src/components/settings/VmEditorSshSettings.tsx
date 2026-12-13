import { AuthProvidersManageScope } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Button } from "../ui/button";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type Environment = ReturnType<typeof useSettingsScope>["connectedEnvironments"][number];

/** Open VM in Zed for VM threads, and the keys the user confirmed Zed may sign in with. */
export function VmEditorSshRow({ offered }: { readonly offered: ReadonlyArray<Environment> }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const enabled = useScopedSettings((settings) => settings.vm.editorSsh);
  const keys = useScopedSettings((settings) => settings.vm.editorSshKeys);
  if (!offered.some((environment) => environment.serverConfig?.vmEditorSsh === true)) return null;
  return (
    <SettingsRow
      {...setting("vm-editor-ssh")}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      description={gt`Open VM in Zed, in a VM thread's menu and details, opens the VM's files in Zed on the server's computer, over SSH. Zed then trusts what the agent wrote, and its terminal and language servers run in the VM. Projects start in Zed's Restricted Mode until you trust them.`}
      control={
        <ScopedSwitch
          settingKeys={["vm"]}
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ vm: { editorSsh: Boolean(checked) } })}
          aria-label={gt`Open VM threads in Zed`}
        />
      }
    >
      {keys.length === 0 ? null : (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground text-sm">
            <T>Keys Zed may sign in with:</T>
          </p>
          <ul className="flex flex-col gap-1.5">
            {keys.map((key) => (
              <li
                key={key.publicKey}
                className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-1.5"
              >
                <span className="min-w-0 break-all font-mono text-xs">
                  {key.publicKey.split(" ")[0]} {key.fingerprint}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    updateSettings({
                      vm: {
                        editorSshKeys: keys.filter((other) => other.publicKey !== key.publicKey),
                      },
                    })
                  }
                >
                  <T context="verb, stops Zed signing in with an SSH key">Remove</T>
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SettingsRow>
  );
}
