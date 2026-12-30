import { RTC_AUTH_CHANNEL_LABEL } from "@t3tools/contracts/rtcAuth";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** One client peer per dial: it offers, with reliable, ordered channels. */
export interface RtcPeer {
  /** The channel whose opening makes the peer ready: "rpc", for `/ws`, or a guest's "http". */
  readonly channel: DataChannelLike;
  /**
   * "http", binary (`ArrayBuffer` messages): undefined until "rpc" opens, then created and opening.
   * The environment may close it alone; it closes with the peer.
   */
  readonly httpChannel: () => DataChannelLike | undefined;
  /**
   * "f10-auth", text, to the environment's gateway: created on the first call once "rpc" is
   * open, then the same channel; undefined before that, after the peer closed, or where the
   * platform has none yet.
   */
  readonly authChannel?: () => DataChannelLike | undefined;
  /**
   * Sets the local offer and returns its SDP once ICE gathering completes; with STUN, as soon as a
   * srflx candidate is in it, or after a short bound with whatever has gathered.
   */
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
  /**
   * Runs once when ICE has a working path, so `dtlsConnected` can tell a DTLS handshake that
   * never finishes (a browser without DTLS 1.3) from a dead path. Absent where it can't be told.
   */
  readonly onIceConnected?: (listener: () => void) => void;
  readonly dtlsConnected?: () => boolean;
  /** The selected pair's path, read from `getStats`; undefined when it can't be told. */
  readonly path: () => Promise<RtcPath | undefined>;
  readonly close: () => void;
}

/** `nat-traversal`: one side reached the other at an address its NAT mapped (found via STUN). */
export type RtcPath = "direct" | "nat-traversal";

export interface RtcPeerConfig {
  /** A checked `stun:host[:port]` URL (`isRtcStunUrl`); without it, host candidates only. */
  readonly stun?: string | undefined;
  /**
   * The peer of a guest link: "http" is its only channel and takes the place of "rpc", since the
   * environment ends a guest's peer that opens another. Only web pages dial as a guest.
   */
  readonly guest?: true | undefined;
}

export class RtcPeerFactory extends Context.Service<
  RtcPeerFactory,
  {
    readonly create: (config: RtcPeerConfig) => RtcPeer;
    /** Its peers always offer DTLS 1.3 (the desktop app's own Chromium), so a stall is the path. */
    readonly dtls13?: true;
  }
>()("@t3tools/client-runtime/rtc/peer/RtcPeerFactory") {}

/**
 * Where the OS suspends a backgrounded app (mobile), a dial can't finish there and would spend
 * the device's ntfy budget, so dials wait for the foreground. Absent on web and desktop.
 */
export class RtcDialGate extends Context.Service<
  RtcDialGate,
  {
    readonly isForeground: () => boolean;
    /** Returns the unsubscribe. */
    readonly onChange: (listener: (foreground: boolean) => void) => () => void;
  }
>()("@t3tools/client-runtime/rtc/peer/RtcDialGate") {}

type RtcStat = Readonly<Record<string, unknown>>;

const PRIVATE_IPV4 = [
  [0, 0, 8],
  [10, 0, 8],
  [127, 0, 8],
  [169, 254, 16],
  [172, 16, 12],
  [192, 168, 16],
  [100, 64, 10], // CGNAT, and Tailscale's addresses
  [192, 0, 24], // IETF protocol assignments
  [198, 18, 15], // benchmarking
] as const;

const isPublicAddress = (address: string): boolean => {
  if (address.endsWith(".local")) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped !== null) return isPublicAddress(mapped[1]!);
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
 * NAT traversal iff either selected candidate is srflx (or relay), or prflx at a public address.
 * Chrome may hide a remote prflx address; then the types alone decide (srflx local end or not).
 * `transport.selectedCandidatePairId` first; Firefox may lack it, so `selected`, then nominated.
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
    if (type !== "prflx") return false;
    const address = candidateAddress(end!);
    return address !== "" && isPublicAddress(address);
  })
    ? "nat-traversal"
    : "direct";
};

// Structural slices of the W3C API, so this module compiles without DOM types (React Native).
interface DtlsTransportLike {
  readonly state?: string;
  getRemoteCertificates?: () => ReadonlyArray<ArrayBuffer>;
}
interface PeerConnectionLike {
  readonly localDescription: { readonly sdp: string } | null;
  readonly iceGatheringState: string;
  readonly iceConnectionState?: string;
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
    type:
      | "icegatheringstatechange"
      | "iceconnectionstatechange"
      | "connectionstatechange"
      | "icecandidate",
    listener: () => void,
  ): void;
  removeEventListener(type: "iceconnectionstatechange", listener: () => void): void;
  getStats(): Promise<{ values(): Iterable<RtcStat> }>;
  close(): void;
}
type PeerConnectionConstructor = new (config: {
  readonly iceServers: ReadonlyArray<{ readonly urls: string }>;
}) => PeerConnectionLike;

/** Like the environment's bound: past it the offer goes out with the candidates gathered so far. */
const GATHER_TIMEOUT_MS = 5_000;
/**
 * With STUN, like the environment's STUN gather timeout, so an unreachable server (UDP blocked,
 * an offline LAN or tailnet) delays each dial by this, not by `GATHER_TIMEOUT_MS`.
 */
const STUN_GATHER_TIMEOUT_MS = 1_500;

/** Past the first srflx, for host candidates still coming in. Within `STUN_GATHER_TIMEOUT_MS`. */
const SRFLX_GRACE_MS = 100;

/** A peer's ICE gathering, as `gathered` reads it. */
export interface RtcGatherSource {
  readonly complete: () => boolean;
  readonly hasSrflx: () => boolean;
  /** Called on every candidate and gathering state change. */
  readonly onChange: (listener: () => void) => void;
}

/**
 * Most host candidates precede any srflx, but not all: Chrome announces an mDNS host name only
 * once the name is registered, which can come after a fast STUN reply. So the offer waits a
 * little past the first srflx, or until gathering completes.
 *
 * @public
 */
export const gathered = (source: RtcGatherSource, stun: boolean) =>
  new Promise<void>((resolve) => {
    if (source.complete()) return resolve();
    // oxlint-disable-next-line effecttsgo/global-timers -- RtcPeer is a Promise API over the W3C peer, outside an Effect runtime.
    const timer = setTimeout(finish, stun ? STUN_GATHER_TIMEOUT_MS : GATHER_TIMEOUT_MS);
    let grace: ReturnType<typeof setTimeout> | undefined;
    function finish() {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve();
    }
    const check = () => {
      if (source.complete()) return finish();
      if (stun && grace === undefined && source.hasSrflx())
        // oxlint-disable-next-line effecttsgo/global-timers -- As above.
        grace = setTimeout(finish, SRFLX_GRACE_MS);
    };
    check();
    source.onChange(check);
  });

const w3cGatherSource = (pc: PeerConnectionLike): RtcGatherSource => ({
  complete: () => pc.iceGatheringState === "complete",
  hasSrflx: () => pc.localDescription?.sdp.includes(" typ srflx") ?? false,
  onChange: (listener) => {
    pc.addEventListener("icegatheringstatechange", listener);
    pc.addEventListener("icecandidate", listener);
  },
});

const openPeerConnection = (
  RTCPeerConnection: PeerConnectionConstructor,
  config: RtcPeerConfig,
): { readonly pc: PeerConnectionLike; readonly stun: boolean } => {
  if (config.stun === undefined)
    return { pc: new RTCPeerConnection({ iceServers: [] }), stun: false };
  try {
    return { pc: new RTCPeerConnection({ iceServers: [{ urls: config.stun }] }), stun: true };
  } catch {
    // A URL this platform refuses costs only the srflx candidates, never the dial.
    return { pc: new RTCPeerConnection({ iceServers: [] }), stun: false };
  }
};

/** Wraps the W3C `RTCPeerConnection`: host candidates, plus srflx ones with a STUN server. */
const makeW3cRtcPeer = (
  RTCPeerConnection: PeerConnectionConstructor,
  config: RtcPeerConfig,
): RtcPeer => {
  const { pc, stun } = openPeerConnection(RTCPeerConnection, config);
  // Before the offer, so the offer has a data section. A v1 sidecar adopts whichever channel
  // opens first, so "http" waits for "rpc"; once SCTP is up, a new channel needs no renegotiation.
  const channel = pc.createDataChannel(config.guest ? "http" : "rpc", { ordered: true });
  if (config.guest) channel.binaryType = "arraybuffer";
  let httpChannel: DataChannelLike | undefined = config.guest ? channel : undefined;
  let authChannel: DataChannelLike | undefined;
  channel.addEventListener("open", () => {
    if (httpChannel !== undefined || pc.connectionState === "closed") return;
    const created = pc.createDataChannel("http", { ordered: true });
    created.binaryType = "arraybuffer";
    httpChannel = created;
  });
  return {
    channel,
    httpChannel: () => httpChannel,
    authChannel: () => {
      if (config.guest) return undefined;
      if (authChannel !== undefined) return authChannel;
      if (channel.readyState !== "open" || pc.connectionState === "closed") return undefined;
      authChannel = pc.createDataChannel(RTC_AUTH_CHANNEL_LABEL, { ordered: true });
      return authChannel;
    },
    createOffer: async () => {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(w3cGatherSource(pc), stun);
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
    onIceConnected: (listener) => {
      const connected = () =>
        pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
      if (connected()) return listener();
      const check = () => {
        if (!connected()) return;
        pc.removeEventListener("iceconnectionstatechange", check);
        listener();
      };
      pc.addEventListener("iceconnectionstatechange", check);
    },
    dtlsConnected: () =>
      pc.sctp?.transport.state === "connected" || pc.connectionState === "connected",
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
export const layerW3c = (
  RTCPeerConnection: PeerConnectionConstructor,
  options?: { readonly dtls13?: true },
) =>
  Layer.succeed(
    RtcPeerFactory,
    RtcPeerFactory.of({
      create: (config) => makeW3cRtcPeer(RTCPeerConnection, config),
      ...options,
    }),
  );
