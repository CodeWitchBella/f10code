import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { recordVisitForThread } from "~/browserHistoryStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { useHostFiles } from "~/state/vmThread";

import {
  canOpenGuestPages,
  canOpenLinksInApp,
  isWebUrl,
  resolveBrowserLinkTargetPreference,
  resolveLinkTarget,
  type ResolveLinkTargetInput,
} from "./browserLinkTarget";
import { isBrowserSettingsReadError, openUrlInPreview } from "./openFileInPreview";
import { guestLoopbackAddress } from "./guestLoopback";
import { useOpenInSystemBrowser } from "./useOpenInSystemBrowser";

const NO_MODIFIER = { metaKey: false, ctrlKey: false } as const;

/** Rejects on settings read failure without opening a browser, or if the system-browser fallback fails. */
export function useOpenLink(threadRef: ScopedThreadRef | null | undefined): (
  url: string,
  options?: {
    readonly event?: ResolveLinkTargetInput["event"];
    readonly threadRef?: ScopedThreadRef | undefined;
  },
) => Promise<void> {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const hostLoopback = useHostFiles(threadRef);
  const openInSystemBrowser = useOpenInSystemBrowser(
    threadRef?.environmentId ?? null,
    hostLoopback,
  );
  return async (url, options = {}) => {
    const targetThreadRef = options.threadRef ?? threadRef;
    const guestPage = !hostLoopback && guestLoopbackAddress(url) !== null;
    const target =
      guestPage && isWebUrl(url) && canOpenGuestPages(targetThreadRef)
        ? "app"
        : resolveLinkTarget({
            url,
            event: options.event ?? NO_MODIFIER,
            preference: await resolveBrowserLinkTargetPreference(),
            canOpenInApp: !guestPage && canOpenLinksInApp(targetThreadRef),
          });
    if (target === "app" && targetThreadRef) {
      const result = await openUrlInPreview({ threadRef: targetThreadRef, url, openPreview });
      if (isAtomCommandInterrupted(result)) return;
      if (result._tag === "Success") {
        recordVisitForThread(targetThreadRef, url);
        return;
      }
      const failure = squashAtomCommandFailure(result);
      if (guestPage || isBrowserSettingsReadError(failure)) throw failure;
      console.error(result.cause);
    }
    await openInSystemBrowser(url);
  };
}
