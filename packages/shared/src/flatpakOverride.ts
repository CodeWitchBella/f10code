import type { HostFolderOverride } from "@t3tools/contracts";

import { LINUX_DESKTOP_ENTRY_ID } from "./distribution.ts";

const SHELL_SAFE = /^[\w@%+=,./-]+$/;

const shellQuote = (value: string) =>
  SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

function normalizePosix(path: string): string {
  const segments: Array<string> = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * The Flatpak override a user runs on the host so the sandboxed app sees `hostPath`, and the
 * one that takes it back. The app never writes overrides; it only shows these. It refuses home,
 * anything holding it, and anything in a hidden folder of home (`~/.config` and the like run
 * code at login), and paths with `:`, which `--filesystem=` reads as a mode suffix.
 */
export function composeHostFolderOverride(
  hostPath: string,
  homeDirectory: string,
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
  const home = normalizePosix(homeDirectory);
  if (home === path || home.startsWith(path === "/" ? "/" : `${path}/`)) {
    return refused("This would give the app your whole home folder. Choose a project folder.");
  }
  if (path.startsWith(`${home}/.`)) {
    return refused(
      "Folders inside hidden folders of your home hold settings that can run code at login, so the app won't ask for them. Move the project elsewhere.",
    );
  }
  const command = (flag: string) =>
    `flatpak override --user --${flag}=${shellQuote(path)} ${LINUX_DESKTOP_ENTRY_ID}`;
  return {
    kind: "command",
    path,
    grantCommand: command("filesystem"),
    revokeCommand: command("nofilesystem"),
  };
}
