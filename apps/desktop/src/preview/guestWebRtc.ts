// The window's own environment needs loopback candidates process-wide (`DesktopEarlyElectronStartup`),
// and Chromium lifts mDNS hiding for a page granted `media`: without this a Browser-panel page the
// user lets use the camera could read the host's LAN, Tailscale and loopback addresses from ICE.
export const GUEST_WEBRTC_IP_HANDLING_POLICY = "default_public_interface_only";

export const restrictGuestWebRtc = (
  contents: Pick<Electron.WebContents, "setWebRTCIPHandlingPolicy">,
): void => contents.setWebRTCIPHandlingPolicy(GUEST_WEBRTC_IP_HANDLING_POLICY);
