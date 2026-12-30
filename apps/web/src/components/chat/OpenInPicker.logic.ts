import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

import type { RemoteOpenMode } from "../../remoteOpen";

type EditorConfig = Pick<ServerConfig, "availableEditors" | "availableEditorsPending">;

/**
 * The server looked and found no editor or file manager to open (F10 Code's Flatpak), so nothing
 * offers to try. While it still looks, the buttons stay in place.
 */
export function hostReportedNoEditors(config: EditorConfig | null | undefined): boolean {
  return config?.availableEditors.length === 0 && config.availableEditorsPending !== true;
}

export function shouldShowOpenInPicker(input: {
  readonly activeProjectName: string | undefined;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly hostEnvironmentId: string | null;
  readonly remoteOpenMode: RemoteOpenMode;
  readonly hostConfig: EditorConfig | null | undefined;
}): boolean {
  if (!input.activeProjectName) return false;
  if (input.remoteOpenMode === "local-exec" && hostReportedNoEditors(input.hostConfig)) {
    return false;
  }
  if (
    input.activeThreadEnvironmentId === input.primaryEnvironmentId ||
    input.activeThreadEnvironmentId === input.hostEnvironmentId
  ) {
    return true;
  }
  return input.remoteOpenMode !== "local-exec";
}

export type FileManagerAction = "open" | "reveal" | "unavailable";

/**
 * The file manager opens folders and shows files in their folder. A path whose read has not
 * settled may be either, and a file needs the server's reveal support, so both wait.
 */
export function fileManagerActionForPath(input: {
  readonly isFolder: boolean;
  readonly isSettled: boolean;
  readonly canReveal: boolean;
}): FileManagerAction {
  if (input.isFolder) return "open";
  return input.isSettled && input.canReveal ? "reveal" : "unavailable";
}
