import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import type { EnvironmentPresentation } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type EditorSshKeys = ServerSettings["vm"]["editorSshKeys"];

/** What Open VM in Zed does, and the keys the user confirmed Zed may sign in with. */
export function VmEditorSshRow({
  offered,
}: {
  readonly offered: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  if (!offered.some((environment) => environment.serverConfig?.vmEditorSsh === true)) return null;
  return (
    <SettingsRow
      // Not `serverScoped`: each machine keeps its own keys, so none is written to another.
      {...setting("vm-editor-ssh")}
      description={gt`Open VM in Zed, in a VM thread's menu and details, opens the VM's files in Zed on the server's computer, over SSH. Its terminal and language servers run in the VM. Zed signs in only with a key you confirmed the first time; removing a key closes its connections.`}
    >
      {offered.map(({ environmentId, label, serverConfig }) => (
        <VmEditorSshKeysList
          key={environmentId}
          environmentId={environmentId}
          label={offered.length > 1 ? label : null}
          streamed={serverConfig?.settings.vm.editorSshKeys ?? []}
        />
      ))}
    </SettingsRow>
  );
}

function VmEditorSshKeysList({
  environmentId,
  label,
  streamed,
}: {
  readonly environmentId: EnvironmentId;
  /** Set when several environments share the page. */
  readonly label: string | null;
  readonly streamed: EditorSshKeys;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  // The reply can come before the settings stream; a second removal must not bring a key back.
  const [saved, setSaved] = useState<{ streamed: EditorSshKeys; keys: EditorSshKeys } | null>(null);
  const keys = saved?.streamed === streamed ? saved.keys : streamed;
  if (keys.length === 0) return null;

  const remove = async (publicKey: string) => {
    setSaving(true);
    const result = await save({
      environmentId,
      input: {
        patch: { vm: { editorSshKeys: keys.filter((key) => key.publicKey !== publicKey) } },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSaved({ streamed, keys: result.value.vm.editorSshKeys });
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Couldn't remove the key`,
      description: formatEnvironmentQueryError(result.cause, m),
    });
  };

  return (
    <div className="flex flex-col gap-2 pt-2 pb-3.5">
      {label === null ? null : (
        <div className="text-xs font-medium text-muted-foreground">{label}</div>
      )}
      <p className="text-muted-foreground text-sm">
        <T>Keys Zed may sign in with:</T>
      </p>
      <ul {...(label === null ? {} : { "aria-label": label })} className="flex flex-col gap-1.5">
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
              disabled={!canManage || saving || isManagedSettingPath(policy, "vm.editorSshKeys")}
              onClick={() => void remove(key.publicKey)}
            >
              <T context="verb, stops Zed signing in with an SSH key">Remove</T>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
