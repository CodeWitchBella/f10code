import { thrownErrorMessage, translatableError } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { readPreparedConnection } from "~/state/session";

function clickDownload(href: string, fileName: string) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  anchor.click();
}

/**
 * Saves an environment URL as `fileName`. Over RTC, Chromium cancels an `<a download>` to the
 * Service Worker's prefix without asking the worker, so the bytes come off the channel into a
 * blob first: the whole file is held in memory until the save starts.
 */
export async function saveEnvironmentFile(
  environmentId: EnvironmentId,
  url: string,
  fileName: string,
): Promise<void> {
  const rtcHttp = readPreparedConnection(environmentId)?.rtcHttp;
  if (rtcHttp === undefined) return clickDownload(url, fileName);
  const response = await rtcHttp.fetch(url);
  if (!response.ok) throw translatableError(msg`The file could not be loaded. Try again.`);
  const blobUrl = URL.createObjectURL(await response.blob());
  // Browsers may start reading the blob after the click's task.
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  clickDownload(blobUrl, fileName);
}

/** `saveEnvironmentFile` for a click handler: a failure becomes a toast, so this never rejects. */
export function startEnvironmentFileSave(
  environmentId: EnvironmentId,
  url: string,
  fileName: string,
): Promise<void> {
  return saveEnvironmentFile(environmentId, url, fileName).catch(async (cause: unknown) => {
    const m = await getMessages();
    toastManager.add({
      type: "error",
      title: m(msg`Could not save file`),
      description: thrownErrorMessage(cause, m) ?? m(msg`Please try again.`),
    });
  });
}
