import type { EditorId, EnvironmentId } from "@t3tools/contracts";

import type { RemoteOpenMode } from "../../remoteOpen";

/** A host with no editor or file manager to open (F10 Code's Flatpak) offers no way to try. */
export function hasEditorsToOffer(input: {
  readonly remoteOpenMode: RemoteOpenMode;
  readonly availableEditors: ReadonlyArray<EditorId>;
}): boolean {
  return input.remoteOpenMode !== "local-exec" || input.availableEditors.length > 0;
}

export function shouldShowOpenInPicker(input: {
  readonly activeProjectName: string | undefined;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly hostEnvironmentId: string | null;
  readonly remoteOpenMode: RemoteOpenMode;
  readonly availableEditors: ReadonlyArray<EditorId>;
}): boolean {
  if (!input.activeProjectName || !hasEditorsToOffer(input)) return false;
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
