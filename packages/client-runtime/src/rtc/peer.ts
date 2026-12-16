import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** One client peer per dial: it offers, with two reliable, ordered channels. */
export interface RtcPeer {
  /** "rpc", for `/ws`: the peer is ready once it is open. */
  readonly channel: DataChannelLike;
  /**
   * "http", binary (`ArrayBuffer` messages): undefined until "rpc" opens, then created and opening.
   * The environment may close it alone; it closes with the peer.
   */
  readonly httpChannel: () => DataChannelLike | undefined;
  /** Sets the local offer and returns its SDP once ICE gathering completes. */
  readonly createOffer: () => Promise<string>;
  readonly acceptAnswer: (sdp: string) => Promise<void>;
  /**
   * DER certificates the DTLS peer presented, or "unsupported" where the platform has no
   * `getRemoteCertificates` (older Safari, for example); its DTLS stack still enforces the SDP
   * fingerprint.
   */
  readonly remoteCertificates: () => ReadonlyArray<ArrayBuffer> | "unsupported";
  /** Runs once when ICE or DTLS fails, or the connection closes. */
  readonly onFailed: (listener: () => void) => void;
  readonly close: () => void;
}

export class RtcPeerFactory extends Context.Service<
  RtcPeerFactory,
  { readonly create: () => RtcPeer }
>()("@t3tools/client-runtime/rtc/peer/RtcPeerFactory") {}

// Structural slices of the W3C API, so this module compiles without DOM types (React Native).
interface DtlsTransportLike {
  getRemoteCertificates?: () => ReadonlyArray<ArrayBuffer>;
}
interface PeerConnectionLike {
  readonly localDescription: { readonly sdp: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState: string;
  readonly sctp: { readonly transport: DtlsTransportLike } | null;
  createDataChannel(
    label: string,
    init: { readonly ordered: boolean },
  ): DataChannelLike & { binaryType: string };
  createOffer(): Promise<{ readonly type: string; readonly sdp?: string }>;
  setLocalDescription(description: { readonly type: string; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(description: {
    readonly type: "answer";
    readonly sdp: string;
  }): Promise<void>;
  addEventListener(
    type: "icegatheringstatechange" | "connectionstatechange",
    listener: () => void,
  ): void;
  close(): void;
}
type PeerConnectionConstructor = new (config: {
  readonly iceServers: ReadonlyArray<never>;
}) => PeerConnectionLike;

/** Like the environment's bound: past it the offer goes out with the candidates gathered so far. */
const GATHER_TIMEOUT_MS = 5_000;

/** Wraps the W3C `RTCPeerConnection`. No STUN or TURN in phase 1: host candidates only. */
const makeW3cRtcPeer = (RTCPeerConnection: PeerConnectionConstructor): RtcPeer => {
  const pc = new RTCPeerConnection({ iceServers: [] });
  // Before the offer, so the offer has a data section. A v1 sidecar adopts whichever channel
  // opens first, so "http" waits for "rpc"; once SCTP is up, a new channel needs no renegotiation.
  const channel = pc.createDataChannel("rpc", { ordered: true });
  let httpChannel: DataChannelLike | undefined;
  channel.addEventListener("open", () => {
    if (httpChannel !== undefined || pc.connectionState === "closed") return;
    const created = pc.createDataChannel("http", { ordered: true });
    created.binaryType = "arraybuffer";
    httpChannel = created;
  });
  return {
    channel,
    httpChannel: () => httpChannel,
    createOffer: async () => {
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          // oxlint-disable-next-line effecttsgo/global-timers -- RtcPeer is a Promise API over the W3C peer, outside an Effect runtime.
          const timer = setTimeout(resolve, GATHER_TIMEOUT_MS);
          pc.addEventListener("icegatheringstatechange", () => {
            if (pc.iceGatheringState !== "complete") return;
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return pc.localDescription?.sdp ?? "";
    },
    acceptAnswer: (sdp) => pc.setRemoteDescription({ type: "answer", sdp }),
    remoteCertificates: () => {
      const transport = pc.sctp?.transport;
      if (transport === undefined) return [];
      return transport.getRemoteCertificates?.() ?? "unsupported";
    },
    onFailed: (listener) => {
      let fired = false;
      pc.addEventListener("connectionstatechange", () => {
        if (fired || (pc.connectionState !== "failed" && pc.connectionState !== "closed")) return;
        fired = true;
        listener();
      });
    },
    close: () => pc.close(),
  };
};

/**
 * The platform's `RTCPeerConnection`, when it has one (browsers and Electron renderers).
 *
 * @public
 */
export const w3cPeerConnection = (): Option.Option<PeerConnectionConstructor> =>
  Option.fromNullishOr(
    (globalThis as unknown as { readonly RTCPeerConnection?: PeerConnectionConstructor })
      .RTCPeerConnection,
  );

/**
 * Provide only where `w3cPeerConnection()` is some; without it RTC routes report unsupported.
 *
 * @public
 */
export const layerW3c = (RTCPeerConnection: PeerConnectionConstructor) =>
  Layer.succeed(
    RtcPeerFactory,
    RtcPeerFactory.of({ create: () => makeW3cRtcPeer(RTCPeerConnection) }),
  );
