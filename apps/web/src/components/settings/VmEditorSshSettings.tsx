import { AuthProvidersManageScope } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { hostCommandMachine } from "../HostFolderAccessDialog";
import { Button } from "../ui/button";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export const sshIncludeLine = (path: string) => `Include "${path}"`;

type Environment = ReturnType<typeof useSettingsScope>["connectedEnvironments"][number];

/** Open VM in Zed for VM threads, and the line the user's ssh config needs once per machine. */
export function VmEditorSshRow({ offered }: { readonly offered: ReadonlyArray<Environment> }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const enabled = useScopedSettings((settings) => settings.vm.editorSsh);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const setups = offered.flatMap((environment) => {
    const path = environment.serverConfig?.vmEditorSshConfig;
    return path === undefined
      ? []
      : [
          {
            environmentId: environment.environmentId,
            machine: hostCommandMachine(environment, primaryEnvironmentId),
            line: sshIncludeLine(path),
          },
        ];
  });
  if (setups.length === 0) return null;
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
      {enabled ? (
        <div className="flex flex-col gap-3">
          {setups.map((setup) => (
            <div key={setup.environmentId} className="flex flex-col gap-2">
              <p className="text-muted-foreground text-sm">
                {setup.machine === null ? (
                  <T>
                    Once, add this line at the top of <code>~/.ssh/config</code> on this computer:
                  </T>
                ) : (
                  <T>
                    Once, add this line at the top of <code>~/.ssh/config</code> on{" "}
                    <Var>{setup.machine}</Var>:
                  </T>
                )}
              </p>
              <CopyLine text={setup.line} />
            </div>
          ))}
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function CopyLine({ text }: { readonly text: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "ssh config line",
      unavailableMessage: msg("Clipboard API is unavailable while copying the line."),
      failureMessage: msg("Failed to copy the line to the clipboard."),
    },
  });
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5 font-mono text-sm">
      <span className="min-w-0 break-all">{text}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Copy line`}
        onClick={() => copyToClipboard(text, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
