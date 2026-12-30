// Every connection goes to a proxy whose name never resolves, so it fails at once and sends
// nothing. The rule covers IP addresses too, and keeps the proxy's own name from being looked up.
export const NO_NETWORK_ARGS = [
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--proxy-server=socks5://no-network.invalid:1",
  // Loopback would otherwise skip the proxy.
  "--proxy-bypass-list=<-loopback>",
  // WebRTC would otherwise send UDP, which no proxy carries.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // WebRTC would otherwise look up `.local` names by multicast, past the proxy and the rule.
  "--disable-features=WebRtcHideLocalIpsWithMdns",
];

/** For the browser of a VM's servers, which reaches nothing but the SOCKS proxy on 127.0.0.1. */
export const vmBrowserArgs = (proxyPort: number) => [
  "--headless",
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-gpu",
  "--force-device-scale-factor=2",
  "--hide-scrollbars",
  "--mute-audio",
  // A page would open windows without end. `Page.windowOpen` still tells which link a user clicked.
  "--block-new-web-contents",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  `--proxy-server=socks5://127.0.0.1:${proxyPort}`,
  ...NO_NETWORK_ARGS.slice(2),
  // Chrome's own requests would otherwise reach the proxy too.
  "--disable-background-networking",
  "--disable-component-update",
];
