import type { DesktopSshPairResult } from "@t3tools/contracts";
import { CLI_COMMAND, INSTALL_SCRIPT_URL, WEBSITE_URL } from "@t3tools/shared/distribution";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { APP_VERSION } from "~/branding";
import { CommandBlock } from "../CommandBlock";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";

/** What the user has to do before a host can be paired with over SSH. */
export type SshPairingStepResult = Exclude<
  DesktopSshPairResult,
  { readonly type: "paired" | "setup-cancelled" | "ssh-password-prompt-cancelled" }
>;

const NIGHTLY = APP_VERSION.includes("-nightly.");

// As in docs/user/install.md. Ubuntu needs the package: its AppArmor profile is what lets the
// server's fence start there.
const UBUNTU_INSTALL_COMMANDS = [
  `sudo install -d /usr/share/keyrings
curl -fsSL ${WEBSITE_URL}/apt/f10code-archive-keyring.gpg | sudo tee /usr/share/keyrings/f10code-archive-keyring.gpg >/dev/null
sudo tee /etc/apt/sources.list.d/f10code.sources >/dev/null <<'EOF'
Types: deb
URIs: ${WEBSITE_URL}/apt
Suites: ${NIGHTLY ? "nightly" : "stable"}
Components: main
Signed-By: /usr/share/keyrings/f10code-archive-keyring.gpg
EOF
sudo apt update && sudo apt install f10code-server`,
  `/usr/bin/${CLI_COMMAND} service install`,
];
const LINUX_INSTALL_COMMANDS = [
  // The script installs Stable on a machine without F10, which a Nightly desktop may not match.
  `curl -fsSL ${INSTALL_SCRIPT_URL} | ${NIGHTLY ? `T3CODE_VERSION=${APP_VERSION} ` : ""}sh`,
  `~/.local/bin/${CLI_COMMAND} service install`,
];

function Commands({ commands }: { readonly commands: ReadonlyArray<string> }) {
  return (
    <div className="space-y-2">
      {commands.map((command) => (
        <CommandBlock key={command} command={command} wrap />
      ))}
    </div>
  );
}

export function SshPairingStep({
  host,
  result,
  busy,
  onRetry,
  onBack,
}: {
  readonly host: string;
  readonly result: SshPairingStepResult;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();

  const failure = ((): {
    readonly title: string;
    readonly description: ReactNode;
    readonly commands?: ReadonlyArray<string>;
  } => {
    switch (result.type) {
      case "not-installed": {
        if (result.platform === "unsupported") {
          return {
            title: gt`F10 can't run on ${{ host }}`,
            description: gt`F10's server needs Linux on x86-64. ARM64 isn't supported. To connect to a Mac or Windows PC, install the desktop app there.`,
          };
        }
        return {
          title: result.outdated
            ? gt`F10 on ${{ host }} needs an update`
            : gt`F10 isn't installed on ${{ host }}`,
          description: gt`Run these commands on ${{ host }}, as the user you connect with over SSH, then check again.`,
          commands: result.platform === "ubuntu" ? UBUNTU_INSTALL_COMMANDS : LINUX_INSTALL_COMMANDS,
        };
      }
      case "not-running":
        return {
          title: gt`F10 isn't running on ${{ host }}`,
          description: gt`Start it there as a background service, as the user you connect with over SSH, then check again.`,
          commands: [`${CLI_COMMAND} service install`],
        };
      case "refused-by-policy":
        return {
          title: gt`${{ host }} doesn't allow remote access`,
          description: gt`Its administrator turned remote devices off with a managed policy.`,
        };
      case "busy":
        return {
          title: gt`F10 is still busy with another SSH connection`,
          description: gt`It pairs with one host at a time. If you closed the other one, it ends by itself within a few minutes. Then check again.`,
        };
      case "setup-paused":
        return {
          title: gt`You just cancelled a setup`,
          description: gt`F10 waits a little before it asks again. Check again in ${{ seconds: result.retryAfterSeconds }} seconds.`,
        };
      case "known-hosts-command":
        return {
          title: gt`F10 can't set up ${{ host }} over SSH`,
          description: gt`Your SSH config sets KnownHostsCommand for it. F10 needs that option itself to make sure settings only go to the server you confirmed. Set up remote access in Settings → Sharing & access on ${{ host }}, then check again.`,
        };
      case "remote-changed":
        return {
          title: gt`The settings on ${{ host }} changed`,
          description: gt`Its remote access settings changed while you were confirming, so nothing was changed there. Check again to see them as they are now.`,
        };
      case "desktop-not-set-up":
        return {
          title: gt`Remote access isn't set up on ${{ host }}`,
          description: result.canSetUpDesktop
            ? gt`This desktop has no complete remote access settings to copy to it. Set up remote access in Settings → Sharing & access here or on ${{ host }}, then check again.`
            : gt`Set up remote access in Settings → Sharing & access on ${{ host }}, then check again.`,
        };
      case "ntfy-unreachable":
        return {
          title: gt`${{ host }} can't reach its ntfy server`,
          description:
            result.category === "unauthorized" || result.category === "forbidden"
              ? gt`${{ url: result.ntfyUrl }} refused its access token or topic prefix. Correct them in Settings → Sharing & access on ${{ host }}, then check again.`
              : gt`Pairing goes through ${{ url: result.ntfyUrl }}, which didn't answer ${{ host }}. Check its network and the address, then check again.`,
        };
      case "failed":
        return {
          title:
            result.step === "setup"
              ? gt`Could not set up remote access on ${{ host }}`
              : gt`F10 on ${{ host }} could not create a pairing link`,
          description: (
            <>
              {result.detail === "" ? (
                <T>Its answer wasn't understood. It may run a different version of F10.</T>
              ) : (
                <span className="font-mono text-xs break-words">{result.detail}</span>
              )}
              {result.partlySetUp ? (
                <span className="mt-1 block">
                  <T>
                    Some of the settings may already be copied, and remote access may be on there.
                    Check again to finish.
                  </T>
                </span>
              ) : null}
            </>
          ),
        };
    }
  })();

  return (
    <div className="space-y-4">
      <Alert variant="warning">
        <AlertTitle>{failure.title}</AlertTitle>
        <AlertDescription>{failure.description}</AlertDescription>
      </Alert>
      {failure.commands ? <Commands commands={failure.commands} /> : null}
      <div className="flex justify-end gap-2">
        <Button variant="outline" disabled={busy} onClick={onBack}>
          <T>Back</T>
        </Button>
        <Button disabled={busy} onClick={onRetry}>
          {busy ? gt`Checking…` : gt`Check again`}
        </Button>
      </div>
    </div>
  );
}
