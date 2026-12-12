import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerSshKey } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { APP_BASE_NAME } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Where each forge takes a new SSH key.
const FORGE_KEY_PAGES = [
  { name: "GitHub", url: "https://github.com/settings/ssh/new" },
  { name: "GitLab", url: "https://gitlab.com/-/user_settings/ssh_keys" },
  { name: "Bitbucket", url: "https://bitbucket.org/account/settings/ssh-keys/" },
] as const;

type KeyState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly key: ServerSshKey }
  | { readonly kind: "none" }
  | { readonly kind: "failed"; readonly message: string | null };

/**
 * A sandboxed server has no `~/.ssh`: Git and SSH sign with the app's own key, or with the host's
 * agent once the user grants it. `machine` names where host commands run: null for this computer.
 */
export function AppSshKeySettings({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string | null;
}) {
  const allowed = useAtomValue(serverEnvironment.getSshKey.permissionAtom(environmentId));
  const getSshKey = useAtomCommand(serverEnvironment.getSshKey, { reportFailure: false });
  const [state, setState] = useState<KeyState>({ kind: "loading" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for its key, which it makes on the first ask, when the section shows
  useEffect(() => {
    if (!allowed) return;
    let current = true;
    void getSshKey({ environmentId, input: {} }).then((result) => {
      if (!current) return;
      if (result._tag === "Success") {
        setState(result.value === null ? { kind: "none" } : { kind: "ready", key: result.value });
        return;
      }
      const cause = squashAtomCommandFailure(result);
      setState({
        kind: "failed",
        message: cause instanceof Error ? cause.message : null,
      });
    });
    return () => {
      current = false;
    };
  }, [allowed, environmentId, getSshKey]);

  return <AppSshKeyView allowed={allowed} state={state} machine={machine} />;
}

export function AppSshKeyView({
  allowed,
  state,
  machine,
}: {
  readonly allowed: boolean;
  readonly state: KeyState;
  readonly machine: string | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const app = APP_BASE_NAME;
  const key = state.kind === "ready" ? state.key : null;
  return (
    <SettingsSection id={setting("app-ssh-key").id} title={gt`SSH`}>
      <SettingsRow
        title={gt`App SSH key`}
        description={
          <T>
            <Var>{app}</Var> runs in a sandbox without your <code>~/.ssh</code>, so Git and SSH
            connections sign with this key. Add it to your Git host, or to a server's{" "}
            <code>authorized_keys</code>.
          </T>
        }
      >
        {!allowed ? (
          <p className="text-muted-foreground text-sm">
            <T>This connection cannot read the app's SSH key.</T>
          </p>
        ) : state.kind === "loading" ? (
          <p className="text-muted-foreground text-sm">
            <T>Loading the SSH key…</T>
          </p>
        ) : state.kind === "none" ? (
          <p className="text-muted-foreground text-sm">
            <T>This server uses its own SSH setup.</T>
          </p>
        ) : state.kind === "failed" ? (
          <p className="text-destructive-foreground text-sm">
            {state.message ?? gt`Could not read the SSH key.`}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <PublicKey publicKey={state.key.publicKey} />
            <div className="flex flex-wrap gap-2">
              {FORGE_KEY_PAGES.map((forge) => (
                <Button
                  key={forge.name}
                  size="xs"
                  variant="outline"
                  render={<a href={forge.url} target="_blank" rel="noreferrer" />}
                >
                  <ExternalLinkIcon />
                  {gt`Add to ${{ forge: forge.name }}`}
                </Button>
              ))}
            </div>
          </div>
        )}
      </SettingsRow>
      {key === null ? null : (
        <SettingsRow
          title={gt`Host SSH agent`}
          description={
            key.hostAgentConnected ? (
              <T>
                Connected: <Var>{app}</Var> can sign with the keys loaded in your SSH agent, but
                can't read them.
              </T>
            ) : (
              <T>
                Optional: let <Var>{app}</Var> sign with the keys loaded in your SSH agent. It can
                use them while it runs, but never read them.
              </T>
            )
          }
        >
          <div className="flex flex-col gap-2">
            <p className="text-muted-foreground text-sm">
              {key.hostAgentConnected ? (
                machine === null ? (
                  <T>
                    To stop, run this in a terminal on this computer, then restart <Var>{app}</Var>.
                  </T>
                ) : (
                  <T>
                    To stop, run this in a terminal on <Var>{machine}</Var>, then restart{" "}
                    <Var>{app}</Var> there.
                  </T>
                )
              ) : machine === null ? (
                <T>
                  Run this in a terminal on this computer, then restart <Var>{app}</Var>.
                </T>
              ) : (
                <T>
                  Run this in a terminal on <Var>{machine}</Var>, then restart <Var>{app}</Var>{" "}
                  there.
                </T>
              )}
            </p>
            <CommandBlock
              command={
                key.hostAgentConnected ? key.hostAgentRevokeCommand : key.hostAgentGrantCommand
              }
              wrap
            />
          </div>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

function PublicKey({ publicKey }: { readonly publicKey: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "SSH key",
      unavailableMessage: msg("Clipboard API is unavailable while copying the SSH key."),
      failureMessage: msg("Failed to copy the SSH key to the clipboard."),
    },
  });
  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5 font-mono text-xs">
      <span className="min-w-0 break-all">{publicKey}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Copy SSH key`}
        onClick={() => copyToClipboard(publicKey, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
