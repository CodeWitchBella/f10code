import type { DesktopAppBranding } from "@t3tools/contracts";
import { PRODUCT_NAME, WEBSITE_URL } from "@t3tools/shared/distribution";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
} from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
/** Off until both hosted tracks exist: each is its own origin, so switching means pairing again. */
export const HOSTED_TRACK_SWITCH: boolean = false;
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? PRODUCT_NAME;
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  resolveWebAppStageLabel({
    hostedAppChannel: HOSTED_APP_CHANNEL,
    development: import.meta.env.DEV,
  });
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
export const DESKTOP_DOWNLOAD_URL = WEBSITE_URL;
/** The only page with every distribution's install steps: link there instead of repeating them. */
export const INSTALL_GUIDE_URL = `${WEBSITE_URL}/#install`;
// Off until agents in VMs can use devices. Hides the choice; the stored setting stays as it is.
export const AGENT_DEVICE_ACCESS: boolean = false;
// Off until F10 Code has its own: the stores' and MOBILE_APP_URL's app is upstream's.
export const MOBILE_APP_PUBLISHED: boolean = false;
// Redirects to the App Store or Google Play to match the phone that opens it.
export const MOBILE_APP_URL = "https://t3.codes/mobile";
