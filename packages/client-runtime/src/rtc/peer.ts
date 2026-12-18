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
  /** The connected pair's path, read once from `getStats`; undefined when it can't be told. */
  readonly path: () => Promise<RtcPath | undefined>;
  readonly close: () => void;
}

/** `nat-traversal`: one side reached the other at an address its NAT mapped (found via STUN). */
export type RtcPath = "direct" | "nat-traversal";

export interface RtcPeerConfig {
  /** A checked `stun:host[:port]` URL (`isRtcStunUrl`); without it, host candidates only. */
  readonly stun?: string | undefined;
}

export class RtcPeerFactory extends Context.Service<
  RtcPeerFactory,
  { readonly create: (config: RtcPeerConfig) => RtcPeer }
>()("@t3tools/client-runtime/rtc/peer/RtcPeerFactory") {}

type RtcStat = Readonly<Record<string, unknown>>;

const PRIVATE_IPV4 = [
  [10, 0, 8],
  [127, 0, 8],
  [169, 254, 16],
  [172, 16, 12],
  [192, 168, 16],
  [100, 64, 10], // CGNAT, and Tailscale's addresses
] as const;

const isPublicAddress = (address: string) => {
  // Empty (redacted) or an mDNS name: a host candidate on this network.
  if (address === "" || address.endsWith(".local")) return false;
  if (address.includes(":")) {
    const head = Number.parseInt(address.split(":")[0] || "0", 16);
    // ::, ::1, fe80::/10 link-local, fc00::/7 unique local (Tailscale's fd7a:… too).
    return !(head === 0 || (head & 0xffc0) === 0xfe80 || (head & 0xfe00) === 0xfc00);
  }
  const octets = address.split(".").map(Number);
  if (octets.length !== 4) return false;
  const value = octets.reduce((sum, octet) => sum * 256 + octet, 0);
  return !PRIVATE_IPV4.some(([a, b, bits]) => {
    const base = (a * 256 + b) * 65_536;
    const size = 2 ** (32 - bits);
    return value >= base && value < base + size;
  });
};

const candidateAddress = (candidate: RtcStat) =>
  String(candidate.address ?? candidate.ip ?? "").replace(/^\[|\]$/g, "");

/**
 * NAT traversal iff either selected candidate is srflx (or relay), or prflx at a public address:
 * a prflx candidate on a LAN or tailnet is still a direct path. `transport.selectedCandidatePairId`
 * first; Firefox may lack it, so then `selected`, then a nominated, succeeded pair.
 */
export const rtcPathOf = (stats: Iterable<RtcStat>): RtcPath | undefined => {
  const byId = new Map<string, RtcStat>();
  for (const stat of stats) if (typeof stat.id === "string") byId.set(stat.id, stat);
  const values = [...byId.values()];
  const selectedId = values.find(
    (stat) => stat.type === "transport" && typeof stat.selectedCandidatePairId === "string",
  )?.selectedCandidatePairId as string | undefined;
  const pairs = values.filter((stat) => stat.type === "candidate-pair");
  const pair =
    (selectedId === undefined ? undefined : byId.get(selectedId)) ??
    pairs.find((stat) => stat.selected === true) ??
    pairs.find((stat) => stat.nominated === true && stat.state === "succeeded");
  if (pair === undefined) return undefined;
  const ends = [pair.localCandidateId, pair.remoteCandidateId].map((id) =>
    typeof id === "string" ? byId.get(id) : undefined,
  );
  if (ends.some((end) => end === undefined)) return undefined;
  return ends.some((end) => {
    const type = end!.candidateType;
    if (type === "srflx" || type === "relay") return true;
    return type === "prflx" && isPublicAddress(candidateAddress(end!));
  })
    ? "nat-traversal"
    : "direct";
};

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
  getStats(): Promise<{ values(): Iterable<RtcStat> }>;
  close(): void;
}
type PeerConnectionConstructor = new (config: {
  readonly iceServers: ReadonlyArray<{ readonly urls: string }>;
}) => PeerConnectionLike;

/** Like the environment's bound: past it the offer goes out with the candidates gathered so far. */
const GATHER_TIMEOUT_MS = 5_000;

const openPeerConnection = (
  RTCPeerConnection: PeerConnectionConstructor,
  config: RtcPeerConfig,
): PeerConnectionLike => {
  if (config.stun === undefined) return new RTCPeerConnection({ iceServers: [] });
  try {
    return new RTCPeerConnection({ iceServers: [{ urls: config.stun }] });
  } catch {
    // A URL this platform refuses costs only the srflx candidates, never the dial.
    return new RTCPeerConnection({ iceServers: [] });
  }
};

/** Wraps the W3C `RTCPeerConnection`: host candidates, plus srflx ones with a STUN server. */
const makeW3cRtcPeer = (
  RTCPeerConnection: PeerConnectionConstructor,
  config: RtcPeerConfig,
): RtcPeer => {
  const pc = openPeerConnection(RTCPeerConnection, config);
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
    path: async () => {
      try {
        return rtcPathOf((await pc.getStats()).values());
      } catch {
        return undefined;
      }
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
    RtcPeerFactory.of({ create: (config) => makeW3cRtcPeer(RTCPeerConnection, config) }),
  );
