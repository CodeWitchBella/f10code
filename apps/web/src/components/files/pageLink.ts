import { parseUrl } from "@t3tools/shared/url";
import { getMessages, msg } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";

import { isSealedFrameFocused, sealedFrameHost, wasFocusTakenSince } from "./SealedFrame";

// A page that got one click can post any number of links while its activation lasts.
const SILENT_LINK_INTERVAL_MS = 1_000;
// The click on Cancel is activity too, and would let the page ask again at once, forever.
const ASK_AGAIN_AFTER_CANCEL_MS = 6_000;
// Firefox reports taken focus about 100 ms late.
const TAKEN_FOCUS_RETURNS_MS = 250;

const lastSilentLinkAt = new WeakMap<HTMLIFrameElement, number>();
const cancelledAt = new WeakMap<HTMLIFrameElement, number>();
let asking = false;

/**
 * Whether a message can prove a click in the page that sent it. The page's own activation does,
 * but only where a page can't take focus by itself: the reader's typing would then reach the page
 * and count as its activation. Chromium 158 has both, and the desktop app turns the second on.
 */
const canProvePageClicks = () =>
  "userActivation" in MessageEvent.prototype &&
  (
    document as Document & { readonly featurePolicy?: { readonly features: () => string[] } }
  ).featurePolicy
    ?.features()
    .includes("focus-without-user-activation") === true;

/**
 * Opens a link a page asked for. The address can carry anything the page knows, so without proof
 * that the reader clicked in the page, the reader sees it whole and decides.
 */
export function openPageLink(
  frame: HTMLIFrameElement,
  event: MessageEvent,
  requestedUrl: string,
  open: (url: string) => void,
) {
  if (!isSealedFrameFocused(frame)) return;
  const url = parseUrl(requestedUrl)?.href;
  if (url === undefined) return;
  const view = sealedFrameHost(frame).ownerDocument.defaultView ?? window;
  const now = performance.now();
  if (now - (cancelledAt.get(frame) ?? -Infinity) < ASK_AGAIN_AFTER_CANCEL_MS) return;
  // Pages from a server that isn't updated yet, or that hide it, send no activation.
  const activation = canProvePageClicks()
    ? (event as MessageEvent & { readonly userActivation?: UserActivation | null }).userActivation
    : null;
  if (activation) {
    if (!activation.isActive) return;
    if (now - (lastSilentLinkAt.get(frame) ?? -Infinity) >= SILENT_LINK_INTERVAL_MS) {
      lastSilentLinkAt.set(frame, now);
      open(url);
      return;
    }
  } else if (view.navigator.userActivation?.isActive === false) {
    return;
  }
  if (asking) return;
  asking = true;
  const ask = async () => {
    const m = await getMessages();
    // Focus the page took from a text field is on its way back; nobody clicked then.
    await new Promise((resolve) => window.setTimeout(resolve, TAKEN_FOCUS_RETURNS_MS));
    if (!isSealedFrameFocused(frame) || wasFocusTakenSince(frame, now)) return;
    // Firefox leaves the keyboard with the page otherwise, whatever the dialog focuses.
    view.focus();
    const question = `${m(msg("Open this link from the page?"))}\n${url}`;
    if ((await requestConfirmDialog(question, undefined, view)) === true) open(url);
    else cancelledAt.set(frame, performance.now());
  };
  void ask().finally(() => {
    asking = false;
  });
}
