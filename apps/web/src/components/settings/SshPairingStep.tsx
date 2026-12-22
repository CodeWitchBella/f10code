import type { DesktopSshPairResult } from "@t3tools/contracts";
import { CLI_COMMAND, INSTALL_SCRIPT_URL, WEBSITE_URL } from "@t3tools/shared/distribution";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import { APP_VERSION } from "~/branding";
import { CommandBlock } from "../CommandBlock";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";

/** What the user has to do before a host can be paired with over SSH. */
export type SshPairingStepResult = Exclude<
  DesktopSshPairResult,
  { readonly type: "paired" | "ssh-password-prompt-cancelled" }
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

function SetupChanges({
  changes,
}: {
  readonly changes: Extract<SshPairingStepResult, { type: "needs-setup" }>["changes"];
}) {
  const gt = useGT();
  const tokenText = {
    copy: gt`copied from this desktop`,
    replace: gt`copied from this desktop, replacing the one set there`,
    remove: gt`removed there, because this desktop uses none`,
  };
  const names = {
    "ntfy-url": gt`ntfy server`,
    "topic-prefix": gt`Topic prefix`,
    "ntfy-token": gt`ntfy access token`,
    "web-app-url": gt`Web app`,
  };
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
      {changes.map((change) => (
        <div key={change.setting} className="contents">
          <dt className="text-muted-foreground">{names[change.setting]}</dt>
          <dd className="text-foreground">
            {change.setting === "ntfy-token" ? (
              tokenText[change.action]
            ) : (
              <>
                <span className="font-mono break-all">{change.to}</span>
                {change.from === undefined ? null : (
                  <span className="block text-muted-foreground">
                    <T>
                      replaces{" "}
                      <span className="font-mono break-all">
                        <Var>{change.from}</Var>
                      </span>
                    </T>
                  </span>
                )}
              </>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function SshPairingStep({
  host,
  result,
  busy,
  onConfirmSetup,
  onRetry,
  onBack,
}: {
  readonly host: string;
  readonly result: SshPairingStepResult;
  readonly busy: boolean;
  readonly onConfirmSetup: (planId: string) => void;
  readonly onRetry: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();

  if (result.type === "needs-setup") {
    const copies = result.changes.length > 0;
    return (
      <div className="space-y-4">
        <Alert variant="info">
          <AlertTitle>{gt`Set up remote access on ${{ host }}?`}</AlertTitle>
          <AlertDescription>
            {copies
              ? gt`F10 runs on ${{ host }}, but remote access isn't set up there. These settings would be copied to it from this desktop:`
              : gt`F10 runs on ${{ host }}, but remote access is turned off there. Its own settings stay as they are.`}
          </AlertDescription>
        </Alert>
        {copies ? <SetupChanges changes={result.changes} /> : null}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {gt`This turns on remote access on ${{ host }}: any device with a pairing link from it can then connect from anywhere.`}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onBack}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy} onClick={() => onConfirmSetup(result.planId)}>
            {busy ? gt`Pairing…` : copies ? gt`Copy settings and pair` : gt`Turn on and pair`}
          </Button>
        </div>
      </div>
    );
  }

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
            description: gt`F10's server runs on Linux, on x86-64 and ARM64. To connect to a Mac or Windows PC, install the desktop app there.`,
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
      case "remote-changed":
        return {
          title: gt`The settings on ${{ host }} changed`,
          description: gt`Its remote access settings changed while you were confirming, so nothing was copied. Check again to see them as they are now.`,
        };
      case "desktop-not-set-up":
        return {
          title: gt`Remote access isn't set up on ${{ host }}`,
          description: gt`This desktop has no complete remote access settings to copy to it. Set up remote access in Settings → Sharing & access here or on ${{ host }}, then check again.`,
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
                  <T>Some of the settings were already copied. Checking again shows what's left.</T>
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
