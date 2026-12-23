/**
 * The commands clients show for the user to paste into a terminal on a server's host. Clients build
 * them here, from fixed text and checked fields: agents run beside the server, so a command it sent
 * as text could be theirs. A field that fails its check gives null, and no command is shown.
 */
import type { PreviewStreamHostSetup, VmIsolationFix, VmKvmFix } from "@t3tools/contracts";

import { CLI_COMMAND, LINUX_DESKTOP_ENTRY_ID, DOWNLOADS_URL } from "./distribution.ts";
import { composeHostFolderOverride } from "./flatpakOverride.ts";
import { hostPathWord } from "./hostPath.ts";

const APT_SOURCES_FILE = "/etc/apt/sources.list.d/f10code.sources";
const APT_KEYRING = "/usr/share/keyrings/f10code-archive-keyring.gpg";

/** The apt package of the root-installed VM launcher, from F10 Code's apt repository. */
export const LAUNCHER_PACKAGE = "f10code-vm-launcher";

/**
 * Updates a server installed from the apt repository, with the VM launcher where it is installed:
 * the two must match. The pattern, because apt refuses a package it doesn't have (the launcher on
 * arm64). apt doesn't touch a user's service, so that restarts by itself.
 */
export const APT_SERVER_UPDATE_COMMAND = `sudo apt update && sudo apt install --only-upgrade 'f10code-*' && ${CLI_COMMAND} service restart`;

/** How many subordinate ids isolated VMs need: what useradd gives. */
export const MIN_SUBID_COUNT = 65_536;
/** Below this are the host's own users; granting those would give a VM's user their files. */
export const FIRST_SUBID = 100_000;
const LAST_ID = 2 ** 32 - 2;

// One `sh -c` line, so it also pastes into fish.
const launcherPackageCommand = (suite: string) => {
  const sources = [
    "Types: deb",
    `URIs: ${DOWNLOADS_URL}/apt`,
    `Suites: ${suite}`,
    "Components: main",
    `Signed-By: ${APT_KEYRING}`,
  ]
    .map((line) => `"${line}"`)
    .join(" ");
  return [
    `test -e ${APT_SOURCES_FILE} || sudo sh -c 'install -d /usr/share/keyrings && curl -fsSL ${DOWNLOADS_URL}/apt/f10code-archive-keyring.gpg -o ${APT_KEYRING} && printf "%s\\n" ${sources} > ${APT_SOURCES_FILE}'`,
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

/** The command for a host whose /dev/kvm refuses the server's user. */
export const kvmAccessCommand = (fix: VmKvmFix): string | null =>
  fix.type === "kvm-group" ? 'sudo usermod -aG kvm "$USER"' : vmIsolationCommand(fix);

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

/** Updates the app's Flatpak, asking first about any new permissions. */
export const FLATPAK_UPDATE_COMMAND = `flatpak update ${LINUX_DESKTOP_ENTRY_ID}`;

/** Lets the app's Flatpak update itself, as answering Flatpak's own question does. */
export const FLATPAK_ALLOW_UPDATES_COMMAND = `flatpak permission-set flatpak updates ${LINUX_DESKTOP_ENTRY_ID} yes`;

/** The command that lets the sandboxed app use the host's ssh agent, or takes that back. */
export const hostSshAgentCommand = (access: "grant" | "revoke") =>
  `flatpak override --user --${access === "grant" ? "" : "no"}socket=ssh-auth ${LINUX_DESKTOP_ENTRY_ID}`;

/**
 * The command that repairs the database of a server whose home is `baseDir`. Null for a home that
 * isn't a POSIX path fit to paste, a Windows one included.
 */
export function databaseRepairCommand(baseDir: string | undefined): string | null {
  const home = baseDir === undefined ? null : hostPathWord(baseDir);
  return home === null ? null : `${CLI_COMMAND} doctor --base-dir ${home}`;
}

export const BROWSER_APPARMOR_PROFILE_PATH = "/etc/apparmor.d/t3-chrome-headless-shell";

/** Match Ubuntu's Chrome profile; unconfined adds nothing beyond userns. */
const BROWSER_APPARMOR_PROFILE = [
  "abi <abi/4.0>,",
  "include <tunables/global>",
  "profile t3-chrome-headless-shell /**/tools/chrome-headless-shell/*/*/chrome-headless-shell flags=(unconfined) {",
  "  userns,",
  "  include if exists <local/t3-chrome-headless-shell>",
  "}",
];

/** Chrome's libraries and the fonts it draws text with, as Ubuntu 24.04+ and Fedora name them. */
const BROWSER_PACKAGES = {
  apt: "libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1 fontconfig fonts-liberation",
  dnf: "nss glib2 atk at-spi2-atk at-spi2-core dbus-libs libX11 libxcb libXcomposite libXdamage libXext libXfixes libXrandr libxkbcommon mesa-libgbm alsa-lib expat fontconfig liberation-fonts-all",
};

/**
 * What lets the server's browser start on its host. It never runs `f10` as root: a script install
 * keeps that in a folder the server can write. Null where the package manager isn't known.
 */
export function browserSetupCommand(setup: PreviewStreamHostSetup): string | null {
  if (setup.need === "libraries") {
    switch (setup.packages) {
      case "apt":
        return `sudo apt-get update && sudo apt-get install --no-install-recommends ${BROWSER_PACKAGES.apt}`;
      case "dnf":
        return `sudo dnf install ${BROWSER_PACKAGES.dnf}`;
      case undefined:
        return null;
    }
  }
  const lines = BROWSER_APPARMOR_PROFILE.map((line) => `'${line}'`).join(" ");
  return [
    `test -e ${BROWSER_APPARMOR_PROFILE_PATH} || printf '%s\\n' ${lines} | sudo tee ${BROWSER_APPARMOR_PROFILE_PATH} >/dev/null`,
    `sudo apparmor_parser -r ${BROWSER_APPARMOR_PROFILE_PATH}`,
  ].join("\n");
}
