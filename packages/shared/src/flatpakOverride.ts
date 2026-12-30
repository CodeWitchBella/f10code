import type { HostFolderOverride } from "@t3tools/contracts/hostFolderOverride";

import { LINUX_DESKTOP_ENTRY_ID } from "./distribution.ts";
import { hostPathWord } from "./hostPath.ts";

const SYSTEM_FOLDERS: ReadonlyArray<readonly [folder: string, holds: string]> = [
  ["/run", "runtime sockets, such as Docker's, that control the host"],
  ["/var/run", "runtime sockets, such as Docker's, that control the host"],
  ["/proc", "the host's running processes"],
  ["/sys", "the host's kernel and hardware settings"],
  ["/dev", "the host's devices"],
  ["/etc", "the host's system configuration"],
  ["/usr", "the host's system programs"],
  ["/boot", "the host's kernel and boot loader"],
  ["/var/lib", "the data of the host's system services"],
  ["/sysroot", "the whole host, home folders included, on Fedora Atomic desktops"],
  ["/ostree", "the host's installed systems on Fedora Atomic desktops"],
];

function normalizePosix(path: string): string {
  const segments: Array<string> = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

const isSameOrInside = (path: string, folder: string) =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

// Silverblue and Kinoite keep homes in /var/home and link /home to it.
const withHomeAlias = (path: string) =>
  isSameOrInside(path, "/var/home") ? `/home${path.slice("/var/home".length)}` : path;

// It goes into a shell command the user pastes, so only what an app id or branch can hold.
const FLATPAK_NAME = /^[A-Za-z0-9._-]+$/u;

/** A name from `/.flatpak-info`, the keyfile Flatpak writes into every sandbox, if it's shell-safe. */
export function flatpakInfoName(
  flatpakInfo: string | null | undefined,
  section: string,
  key: string,
): string | undefined {
  let current = "";
  for (const raw of (flatpakInfo ?? "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[") && line.endsWith("]")) current = line.slice(1, -1);
    else if (current === section && line.startsWith(`${key}=`)) {
      const value = line.slice(key.length + 1);
      return FLATPAK_NAME.test(value) ? value : undefined;
    }
  }
  return undefined;
}

/** The app `flatpak override` must name: this Flatpak's own, so forks get theirs. */
export const flatpakOverrideAppId = (flatpakInfo: string | null): string =>
  flatpakInfoName(flatpakInfo, "Application", "name") ?? LINUX_DESKTOP_ENTRY_ID;

/**
 * The Flatpak overrides granting and revoking `hostPath`, shown to the user, never written. Refuses
 * home and what holds it, hidden folders, system folders, `:` (a mode suffix), `\` (unescaped by
 * `--filesystem=`) and characters nobody sees. The server checks symlinks, which need the disk.
 */
export function composeHostFolderOverride(
  hostPath: string,
  homeDirectory: string,
  appId: string,
): HostFolderOverride {
  const trimmed = hostPath.trim();
  const refused = (reason: string): HostFolderOverride => ({
    kind: "refused",
    path: trimmed,
    reason,
  });
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? homeDirectory + trimmed.slice(1) : trimmed;
  if (!expanded.startsWith("/")) {
    return refused("Enter the folder's full path, starting with / or ~/.");
  }
  const path = normalizePosix(expanded);
  if (path.includes(":")) {
    return refused("Flatpak can't grant a path that contains ':'. Rename the folder first.");
  }
  if (path.includes("\\")) {
    return refused("Flatpak reads '\\' in a path as an escape. Rename the folder first.");
  }
  const word = hostPathWord(path);
  if (word === null) {
    return refused(
      "The path contains a line break, control character or invisible character. Rename the folder first.",
    );
  }
  const home = normalizePosix(homeDirectory);
  if (isSameOrInside(home, path) || isSameOrInside(withHomeAlias(home), withHomeAlias(path))) {
    return refused("This would give the app your whole home folder. Choose a project folder.");
  }
  // Anywhere: the client that shows the command doesn't know where the host's homes are.
  if (path.includes("/.")) {
    return refused(
      "Hidden folders hold keys and settings that can run code at login, so the app won't ask for them or for folders inside them. Move the project elsewhere.",
    );
  }
  for (const [folder, holds] of SYSTEM_FOLDERS) {
    if (isSameOrInside(path, folder)) {
      return refused(`${folder} holds ${holds}, so the app won't ask for it.`);
    }
    if (isSameOrInside(folder, path)) {
      return refused(
        `${path} contains ${folder}, which holds ${holds}, so the app won't ask for it.`,
      );
    }
  }
  const command = (flag: string) => `flatpak override --user --${flag}=${word} ${appId}`;
  return {
    kind: "command",
    path,
    grantCommand: command("filesystem"),
    revokeCommand: command("nofilesystem"),
  };
}

/**
 * The host folders a sandbox sees, from `/.flatpak-info`'s `[Context] filesystems=`: the manifest's
 * grants merged with `flatpak override` ones. `"all"` for `host`. Only folder grants count; `xdg-*`
 * and the like are left out, so a folder under one asks for its own grant.
 */
export function flatpakFolderGrants(
  flatpakInfo: string,
  homeDirectory: string,
): ReadonlyArray<string> | "all" {
  let section = "";
  const grants: Array<string> = [];
  for (const rawLine of flatpakInfo.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    if (section !== "[Context]" || !line.startsWith("filesystems=")) continue;
    for (const entry of line.slice("filesystems=".length).split(";")) {
      const grant = entry.trim().replace(/:(?:ro|rw|create)$/u, "");
      if (grant === "" || grant.startsWith("!")) continue;
      if (grant === "host") return "all";
      if (grant === "home" || grant === "~") grants.push(normalizePosix(homeDirectory));
      else if (grant.startsWith("~/")) grants.push(normalizePosix(homeDirectory + grant.slice(1)));
      else if (grant.startsWith("/")) grants.push(normalizePosix(grant));
    }
  }
  return grants;
}

export const isInsideFolder = (path: string, folder: string) =>
  isSameOrInside(withHomeAlias(normalizePosix(path)), withHomeAlias(normalizePosix(folder)));
