/**
 * The commands clients show for the user to paste into a terminal on a server's host. Clients build
 * them here, from fixed text and checked fields: agents run beside the server, so a command it sent
 * as text could be theirs. A field that fails its check gives null, and no command is shown.
 */
import type { PreviewStreamHostSetup, VmIsolationFix } from "@t3tools/contracts";

import { LINUX_DESKTOP_ENTRY_ID, WEBSITE_URL } from "./distribution.ts";
import { composeHostFolderOverride } from "./flatpakOverride.ts";

const APT_SOURCES_FILE = "/etc/apt/sources.list.d/f10code.sources";
const APT_KEYRING = "/usr/share/keyrings/f10code-archive-keyring.gpg";

/** The apt package of the root-installed VM launcher, from F10 Code's apt repository. */
export const LAUNCHER_PACKAGE = "f10code-vm-launcher";

/** How many subordinate ids isolated VMs need: what useradd gives. */
export const MIN_SUBID_COUNT = 65_536;
/** Below this are the host's own users; granting those would give a VM's user their files. */
export const FIRST_SUBID = 100_000;
const LAST_ID = 2 ** 32 - 2;

// One `sh -c` line, so it also pastes into fish.
const launcherPackageCommand = (suite: string) => {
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

/** The command for a host whose VMs don't run isolated. */
export function vmIsolationCommand(fix: VmIsolationFix): string | null {
  if (fix.type === "launcher-package") {
    return fix.suite === "stable" || fix.suite === "nightly"
      ? launcherPackageCommand(fix.suite)
      : null;
  }
  const last = fix.first + MIN_SUBID_COUNT - 1;
  if (!Number.isSafeInteger(fix.first) || fix.first < FIRST_SUBID || last > LAST_ID) return null;
  const range = `${fix.first}-${last}`;
  return `sudo usermod --add-subuids ${range} --add-subgids ${range} "$USER"`;
}

/** The command that installs the host VM broker from the app's own Flatpak, `branch` of it. */
export const vmBrokerInstallCommand = (branch: string): string | null =>
  /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u.test(branch)
    ? `"$(flatpak info --show-location ${LINUX_DESKTOP_ENTRY_ID}//${branch})/files/libexec/f10-vm/f10-vm-launch" broker install`
    : null;

/**
 * The command that lets the sandboxed app see a host folder, or takes that back. The host's home
 * isn't known here, so it is read off the path; the server also refuses links.
 */
export function hostFolderCommand(path: string, access: "grant" | "revoke"): string | null {
  const home = /^((?:\/var)?\/home)(?:\/([^/]+))?/u.exec(path);
  const override = composeHostFolderOverride(
    path,
    home === null ? "/root" : `${home[1]}/${home[2] ?? "user"}`,
    LINUX_DESKTOP_ENTRY_ID,
  );
  // A path that only looks right once normalised isn't the one the user is shown.
  if (override.kind === "refused" || override.path !== path) return null;
  return access === "grant" ? override.grantCommand : override.revokeCommand;
}

/** The command that lets the sandboxed app use the host's ssh agent, or takes that back. */
export const hostSshAgentCommand = (access: "grant" | "revoke") =>
  `flatpak override --user --${access === "grant" ? "" : "no"}socket=ssh-auth ${LINUX_DESKTOP_ENTRY_ID}`;

export const BROWSER_APPARMOR_PROFILE_PATH = "/etc/apparmor.d/t3-chrome-headless-shell";

/** Match Ubuntu's Chrome profile; unconfined adds nothing beyond userns. */
export const BROWSER_APPARMOR_PROFILE = `# Written by \`t3 browser setup\`: lets T3 Code's headless browser use Chrome's sandbox.
abi <abi/4.0>,
include <tunables/global>

profile t3-chrome-headless-shell /**/tools/chrome-headless-shell/*/*/chrome-headless-shell flags=(unconfined) {
  userns,

  include if exists <local/t3-chrome-headless-shell>
}
`;

/** What the browser needs, the current names first; Debian 12 and older have others. */
export const BROWSER_DEBIAN_PACKAGES: ReadonlyArray<readonly [string, ...string[]]> = [
  ["libnss3"],
  ["libglib2.0-0t64", "libglib2.0-0"],
  ["libatk1.0-0t64", "libatk1.0-0"],
  ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"],
  ["libatspi2.0-0t64", "libatspi2.0-0"],
  ["libdbus-1-3"],
  ["libx11-6"],
  ["libxcb1"],
  ["libxcomposite1"],
  ["libxdamage1"],
  ["libxext6"],
  ["libxfixes3"],
  ["libxrandr2"],
  ["libxkbcommon0"],
  ["libgbm1"],
  ["libasound2t64", "libasound2"],
  ["libexpat1"],
];

export const BROWSER_FONT_PACKAGES = ["fontconfig", "fonts-liberation"];

/**
 * What `f10 browser setup` does as root, without running `f10` as root: a script install keeps it
 * in a folder the server can write.
 */
export function browserSetupCommand(need: PreviewStreamHostSetup["need"]): string {
  if (need === "libraries") {
    const packages = [
      ...BROWSER_DEBIAN_PACKAGES.map(([current]) => current),
      ...BROWSER_FONT_PACKAGES,
    ];
    return `sudo apt-get update && sudo apt-get install --no-install-recommends ${packages.join(" ")}`;
  }
  const lines = BROWSER_APPARMOR_PROFILE.split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => `'${line}'`)
    .join(" ");
  return [
    `test -e ${BROWSER_APPARMOR_PROFILE_PATH} || printf '%s\\n' ${lines} | sudo tee ${BROWSER_APPARMOR_PROFILE_PATH} >/dev/null`,
    `sudo apparmor_parser -r ${BROWSER_APPARMOR_PROFILE_PATH}`,
  ].join("\n");
}
