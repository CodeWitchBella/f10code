// The window's own environment needs loopback candidates and mDNS hiding off process-wide
// (`DesktopEarlyElectronStartup`), which would let any Browser-panel page read the host's LAN,
// Tailscale and loopback addresses from its ICE candidates. Pages keep STUN/TURN but no local IPs.
export const GUEST_WEBRTC_IP_HANDLING_POLICY = "default_public_interface_only";

export const restrictGuestWebRtc = (
  contents: Pick<Electron.WebContents, "setWebRTCIPHandlingPolicy">,
): void => contents.setWebRTCIPHandlingPolicy(GUEST_WEBRTC_IP_HANDLING_POLICY);
