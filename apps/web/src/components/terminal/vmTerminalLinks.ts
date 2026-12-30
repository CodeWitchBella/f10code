import type { ProjectListEntriesResult } from "@t3tools/contracts/project";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { resolveTerminalLinkTarget } from "@t3tools/terminal-ghostty/links";

export interface VmTerminalLink {
  readonly relativePath: string;
  readonly directoryPath: string | undefined;
  readonly line: number | undefined;
}

/**
 * The file in the thread's guest `folder` that a VM terminal's path names, or null for one the
 * Files panel can't read.
 */
export function vmTerminalLink(text: string, folder: string): VmTerminalLink | null {
  const { path, line } = guestPath(text, folder);
  const relativePath = path.startsWith("~") ? null : workspaceRelativeFilePath(path, folder);
  if (relativePath === null || relativePath === ".") return null;
  const slash = relativePath.lastIndexOf("/");
  return {
    relativePath,
    directoryPath: slash === -1 ? undefined : relativePath.slice(0, slash),
    line,
  };
}

export function vmTerminalLinkExists(
  link: VmTerminalLink,
  { entries }: ProjectListEntriesResult,
): boolean {
  return entries.some((entry) => entry.kind === "file" && entry.path === link.relativePath);
}

function guestPath(text: string, folder: string) {
  if (!/^file:\/\//iu.test(text)) {
    if (text.startsWith("~")) return { path: text, line: undefined };
    return splitFilePathPosition(resolveTerminalLinkTarget(text, folder));
  }
  // The URI names the guest as its host, so whatever name it gives is this terminal's machine.
  const uri = URL.canParse(text) ? parseFileUrlHref(text, new URL(text).hostname) : null;
  return uri === null
    ? { path: "", line: undefined }
    : {
        path: safeDecodeURIComponent(uri.path),
        line: splitFilePathPosition("", uri.hash).line,
      };
}
