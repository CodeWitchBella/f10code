import { releaseTrackOf } from "@t3tools/shared/cliRelease";
import { CLI_COMMAND, INSTALL_SCRIPT_URL } from "@t3tools/shared/distribution";
import { aptSourceCommand } from "@t3tools/shared/hostCommands";

import { APP_RELEASE_TRACK, APP_VERSION } from "~/branding";
import { CommandBlock } from "./CommandBlock";

const NIGHTLY = releaseTrackOf(APP_VERSION, APP_RELEASE_TRACK) === "nightly";

// As in docs/user/install.md. Ubuntu needs the package: its AppArmor profile is what lets the
// server's fence start there.
const UBUNTU_INSTALL_COMMANDS = [
  `${aptSourceCommand(NIGHTLY ? "nightly" : "stable")}
sudo apt update && sudo apt install f10code-server`,
  `/usr/bin/${CLI_COMMAND} service install`,
];
const LINUX_INSTALL_COMMANDS = [
  `curl -fsSL ${INSTALL_SCRIPT_URL} | ${NIGHTLY ? "F10CODE_CHANNEL=nightly " : ""}sh`,
  `~/.local/bin/${CLI_COMMAND} service install`,
];
// What the server's fence and its VMs run, which a Fedora install may lack.
const FEDORA_INSTALL_COMMANDS = [
  "sudo dnf install git passt squashfs-tools acl",
  ...LINUX_INSTALL_COMMANDS,
];
export const SERVER_INSTALL_COMMANDS = {
  fedora: FEDORA_INSTALL_COMMANDS,
  ubuntu: UBUNTU_INSTALL_COMMANDS,
  linux: LINUX_INSTALL_COMMANDS,
};

export function CommandList({ commands }: { readonly commands: ReadonlyArray<string> }) {
  return (
    <div className="space-y-2">
      {commands.map((command) => (
        <CommandBlock key={command} command={command} wrap />
      ))}
    </div>
  );
}
