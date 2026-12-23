import { msg } from "gt-react";

import { HOSTED_APP_CHANNEL } from "./branding";

/** The hosted build lives under this path; its origin's `/` is the landing page, not the app. */
const HOSTED_BASE_PATH = "/app";
export const ROUTER_BASE_PATH = HOSTED_APP_CHANNEL === null ? "/" : HOSTED_BASE_PATH;

export const HOSTED_NEEDS_RTC_LINK = msg(
  "This web app only connects end-to-end encrypted. In F10 Code on your computer, open Settings, turn on remote access and create a pairing link there.",
);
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
