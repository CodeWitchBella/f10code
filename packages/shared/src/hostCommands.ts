/**
 * The commands clients show for the user to paste into a terminal on a server's host. Clients build
 * them here, from fixed text and checked fields: agents run beside the server, so a command it sent
 * as text could be theirs. A field that fails its check gives null, and no command is shown.
 */
import type { VmKvmFix } from "@t3tools/contracts";

import { WEBSITE_URL } from "./distribution.ts";

const APT_SOURCES_FILE = "/etc/apt/sources.list.d/f10code.sources";
const APT_KEYRING = "/usr/share/keyrings/f10code-archive-keyring.gpg";

/** The apt package of the root-installed VM launcher, from F10 Code's apt repository. */
export const LAUNCHER_PACKAGE = "f10code-vm-launcher";

// One `sh -c` line, so it also pastes into fish.
export const launcherPackageCommand = (suite: string) => {
  const sources = [
    "Types: deb",
    `URIs: ${WEBSITE_URL}/apt`,
    `Suites: ${suite}`,
    "Components: main",
    `Signed-By: ${APT_KEYRING}`,
  ]
    .map((line) => `"${line}"`)
    .join(" ");
  return [
    `test -e ${APT_SOURCES_FILE} || sudo sh -c 'install -d /usr/share/keyrings && curl -fsSL ${WEBSITE_URL}/apt/f10code-archive-keyring.gpg -o ${APT_KEYRING} && printf "%s\\n" ${sources} > ${APT_SOURCES_FILE}'`,
    `sudo apt update && sudo apt install ${LAUNCHER_PACKAGE}`,
  ].join("\n");
};

/** The command for a host whose /dev/kvm refuses the server's user. */
export function kvmAccessCommand(fix: VmKvmFix): string | null {
  if (fix.type === "kvm-group") return 'sudo usermod -aG kvm "$USER"';
  return fix.suite === "stable" || fix.suite === "nightly"
    ? launcherPackageCommand(fix.suite)
    : null;
}
