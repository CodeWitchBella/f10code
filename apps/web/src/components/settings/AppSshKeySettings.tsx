import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSshKey } from "@t3tools/contracts/server";
import { hostSshAgentCommand } from "@t3tools/shared/hostCommands";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";

import { APP_BASE_NAME } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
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
  const { allowed, state } = useAppSshKey(environmentId);
  return <AppSshKeyView allowed={allowed} state={state} machine={machine} />;
}

export function useAppSshKey(environmentId: EnvironmentId) {
  const allowed = useAtomValue(serverEnvironment.getSshKey.permissionAtom(environmentId));
  const key = useEnvironmentQuery(
    allowed ? serverEnvironment.sshKey({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const state: KeyState = key.isSuccess
    ? key.data === null
      ? { kind: "none" }
      : { kind: "ready", key: key.data }
    : key.error !== null
      ? { kind: "failed", message: key.error }
      : { kind: "loading" };
  return { allowed, state };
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
  const key = state.kind === "ready" ? state.key : null;
  return (
    <SettingsSection id={setting("app-ssh-key").id} title={gt`SSH`}>
      <SettingsRow title={gt`App SSH key`} description={<AppSshKeyDescription />}>
        <AppSshKeyContent allowed={allowed} state={state} />
      </SettingsRow>
      {key === null ? null : (
        <SettingsRow
          title={gt`Host SSH agent`}
          description={<HostSshAgentDescription connected={key.hostAgentConnected} />}
        >
          <HostSshAgentContent sshKey={key} machine={machine} />
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

export function AppSshKeyDescription() {
  const app = APP_BASE_NAME;
  return (
    <T>
      <Var>{app}</Var> runs in a sandbox without your <code>~/.ssh</code>, so Git and SSH
      connections sign with this key. Add it to your Git host, or to a server's{" "}
      <code>authorized_keys</code>.
    </T>
  );
}

/** The key where a device machine is added: what it opens there, and where to put it. */
export function DeviceHostSshKeyDescription() {
  const app = APP_BASE_NAME;
  return (
    <T>
      <Var>{app}</Var> signs in to device hosts with this key. Add it to{" "}
      <code>~/.ssh/authorized_keys</code> on the machine that runs the devices. That gives{" "}
      <Var>{app}</Var> a full login there, so use a separate account on that machine.
    </T>
  );
}

export function AppSshKeyContent({
  allowed,
  state,
  forges = true,
}: {
  readonly allowed: boolean;
  readonly state: KeyState;
  /** Offers the Git hosts' pages for adding the key. */
  readonly forges?: boolean;
}) {
  const gt = useGT();
  if (!allowed) {
    return (
      <p className="text-muted-foreground text-sm">
        <T>This connection cannot read the app's SSH key.</T>
      </p>
    );
  }
  if (state.kind === "loading") {
    return (
      <p className="text-muted-foreground text-sm">
        <T>Loading the SSH key…</T>
      </p>
    );
  }
  if (state.kind === "none") {
    return (
      <p className="text-muted-foreground text-sm">
        <T>This server uses its own SSH setup.</T>
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <p className="text-destructive-foreground text-sm">
        {state.message ?? gt`Could not read the SSH key.`}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <PublicKey publicKey={state.key.publicKey} />
      {forges ? (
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
      ) : null}
    </div>
  );
}

export function HostSshAgentDescription({ connected }: { readonly connected: boolean }) {
  const app = APP_BASE_NAME;
  return connected ? (
    <T>
      Connected: <Var>{app}</Var> can sign with the keys loaded in your SSH agent, but can't read
      them.
    </T>
  ) : (
    <T>
      Optional: let <Var>{app}</Var> sign with the keys loaded in your SSH agent. It can use them
      while it runs, but never read them.
    </T>
  );
}

export function HostSshAgentContent({
  sshKey,
  machine,
}: {
  readonly sshKey: ServerSshKey;
  readonly machine: string | null;
}) {
  const app = APP_BASE_NAME;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-sm">
        {sshKey.hostAgentConnected ? (
          machine === null ? (
            <T>
              To stop, run this in a terminal on this computer, then restart <Var>{app}</Var>.
            </T>
          ) : (
            <T>
              To stop, run this in a terminal on <Var>{machine}</Var>, then restart <Var>{app}</Var>{" "}
              there.
            </T>
          )
        ) : machine === null ? (
          <T>
            Run this in a terminal on this computer, then restart <Var>{app}</Var>.
          </T>
        ) : (
          <T>
            Run this in a terminal on <Var>{machine}</Var>, then restart <Var>{app}</Var> there.
          </T>
        )}
      </p>
      <CommandBlock
        command={hostSshAgentCommand(sshKey.hostAgentConnected ? "revoke" : "grant")}
        wrap
      />
    </div>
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
