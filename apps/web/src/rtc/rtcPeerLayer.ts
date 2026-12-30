import { RtcPeer } from "@t3tools/client-runtime/rtc";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { isElectron } from "../env";

/** Without `RTCPeerConnection` (some hardened browsers) RTC routes report unsupported. */
export const layer: Layer.Layer<never> = Option.match(RtcPeer.w3cPeerConnection(), {
  onNone: () => Layer.empty,
  onSome: (peerConnection) =>
    RtcPeer.layerW3c(peerConnection, isElectron ? { dtls13: true } : undefined),
});
