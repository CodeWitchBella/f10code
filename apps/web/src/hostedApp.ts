import { DIRECT_CONNECTIONS } from "@t3tools/client-runtime/connection";
import { msg } from "gt-react";

import { HOSTED_APP_CHANNEL } from "./branding";

const HOSTED_NEEDS_RTC_LINK = msg(
  "This web app only connects end-to-end encrypted. In F10 Code on your computer, open Settings, turn on remote access and create a pairing link there.",
);
const NEEDS_RTC_LINK = msg(
  "F10 only connects end-to-end encrypted. On the other machine, open Settings → Sharing & access, create an end-to-end encrypted pairing link and use that here.",
);

/**
 * Why this app pairs only from an end-to-end encrypted link; null where it may pair directly too.
 * Forms check it before anything is sent to the address a link or the user names.
 */
export const DIRECT_PAIRING_REFUSAL =
  HOSTED_APP_CHANNEL !== null ? HOSTED_NEEDS_RTC_LINK : DIRECT_CONNECTIONS ? null : NEEDS_RTC_LINK;

const HOSTED_OTHER_NTFY = msg(
  "This web app only works with F10's own signaling server, and this link uses another one. Open the link in the desktop app or in the web app your computer serves.",
);

/**
 * Why this build can't use a pairing link that signals through `ntfyUrl`. The page's content
 * security policy blocks every other server, so using the link would only spend its time.
 */
export function hostedNtfyRefusal(
  ntfyUrl: string,
  hosted = HOSTED_APP_CHANNEL !== null,
  allowed = import.meta.env.VITE_HOSTED_APP_NTFY_URL,
) {
  return hosted && new URL(ntfyUrl).origin !== new URL(allowed).origin ? HOSTED_OTHER_NTFY : null;
}
