import { RtcPeer } from "@t3tools/client-runtime/rtc";
import type { F10Rtc, F10RtcEvent, F10RtcPath, F10RtcPeer } from "@t3tools/mobile-f10-rtc-native";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Layer from "effect/Layer";

const RPC = 1;
const HTTP = 2;

type ChannelEventType = "open" | "message" | "close" | "error" | "bufferedamountlow";
type Listener = (event: unknown) => void;

/** A W3C-shaped view of one native channel; its state follows the peer's drained events. */
class NativeChannel implements DataChannelLike {
  readyState: "connecting" | "open" | "closed" = "connecting";
  private threshold = 0;
  private lastBuffered = 0;
  private readonly listeners = new Map<ChannelEventType, Array<Listener>>();

  constructor(
    private readonly peer: F10RtcPeer,
    private readonly id: number,
    private readonly onClose: () => void,
  ) {}

  get bufferedAmount() {
    if (this.readyState === "closed") return this.lastBuffered;
    return (this.lastBuffered = this.peer.bufferedAmount(this.id));
  }

  get bufferedAmountLowThreshold() {
    return this.threshold;
  }

  set bufferedAmountLowThreshold(bytes: number) {
    this.threshold = bytes;
    if (this.readyState !== "closed") this.peer.setBufferedAmountLowThreshold(this.id, bytes);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    if (this.readyState !== "open") throw new Error(`RTC channel ${this.id} is not open`);
    // The SCTP stack can't send RFC 8831's empty message, and nothing on these channels means one.
    if (data.length === 0) return;
    if (typeof data === "string") this.peer.sendText(this.id, data);
    else this.peer.sendBinary(this.id, data.buffer, data.byteOffset, data.byteLength);
  }

  close() {
    this.onClose();
  }

  addEventListener(type: ChannelEventType, listener: Listener) {
    const listeners = this.listeners.get(type);
    if (listeners === undefined) this.listeners.set(type, [listener]);
    else listeners.push(listener);
  }

  dispatch(type: ChannelEventType, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event });
  }

  opened() {
    if (this.readyState !== "connecting") return;
    this.readyState = "open";
    if (this.threshold !== 0) this.peer.setBufferedAmountLowThreshold(this.id, this.threshold);
    this.dispatch("open");
  }

  /**
   * "async" like a W3C `channel.close()` (the event follows, never re-entrantly), "silent" like a
   * channel ended by `pc.close()`.
   */
  closed(event: "sync" | "async" | "silent" = "sync") {
    if (this.readyState === "closed") return;
    void this.bufferedAmount;
    this.readyState = "closed";
    if (event === "sync") this.dispatch("close");
    else if (event === "async") queueMicrotask(() => this.dispatch("close"));
  }
}

const pathStats = (path: F10RtcPath) => [
  { id: "transport", type: "transport", selectedCandidatePairId: "pair" },
  { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" },
  {
    id: "local",
    type: "local-candidate",
    candidateType: path.local.type,
    address: path.local.address,
  },
  {
    id: "remote",
    type: "remote-candidate",
    candidateType: path.remote.type,
    address: path.remote.address,
  },
];

const createNative = (rtc: F10Rtc, stun: string | undefined, onReady: () => void) => {
  if (stun === undefined) return { native: rtc.createPeer(undefined, onReady), stun: false };
  try {
    return { native: rtc.createPeer(stun, onReady), stun: true };
  } catch {
    // A URL the library refuses costs only the srflx candidates, never the dial.
    return { native: rtc.createPeer(undefined, onReady), stun: false };
  }
};

/** `RtcPeer` over the F10Rtc native peer (Rust/str0m): data channels only. */
export const makeNativeRtcPeer = (rtc: F10Rtc, config: RtcPeer.RtcPeerConfig): RtcPeer.RtcPeer => {
  let native: F10RtcPeer | undefined;
  let missedReady = false;
  let ended = false;
  let gatherComplete = false;
  let srflx = false;
  const gatherListeners: Array<() => void> = [];
  const failedListeners: Array<() => void> = [];
  let failedFired = false;

  const fail = () => {
    if (failedFired) return;
    failedFired = true;
    for (const listener of failedListeners) listener();
  };

  const handle = (event: F10RtcEvent) => {
    const channel = event.channel === RPC ? rpc : event.channel === HTTP ? http : undefined;
    switch (event.kind) {
      case "gather":
        srflx ||= event.srflx;
        gatherComplete ||= event.complete;
        for (const listener of gatherListeners) listener();
        return;
      case "open":
        // Before announcing "rpc": the dial resumes inside that dispatch and reads `httpChannel()`.
        if (channel === rpc && http === undefined && !ended) {
          native!.openChannel(HTTP);
          // Only "rpc" ends the native peer; a closed "http" just stops delivering.
          http = new NativeChannel(native!, HTTP, () => http?.closed("async"));
        }
        channel?.opened();
        return;
      case "message":
        if (channel?.readyState === "open") {
          channel.dispatch("message", { data: event.text ?? event.data ?? "" });
        }
        return;
      case "bufferedlow":
        if (channel?.readyState === "open") channel.dispatch("bufferedamountlow");
        return;
      case "channelclosed":
        channel?.closed();
        return;
      case "failed":
        fail();
        return;
      case "closed":
        rpc.closed();
        http?.closed();
        fail();
        ended = true;
        // The native peer joins its thread on dispose; only safe once "closed" was delivered.
        native!.dispose();
        return;
    }
  };

  const drain = () => {
    if (native === undefined) {
      missedReady = true;
      return;
    }
    // Native re-arms `onEventsReady` only after a drain, so drain before any listener runs; a
    // throwing listener must not cost the batch's later events (a "closed" frees the peer).
    const events = native.takeEvents();
    let thrown: { readonly error: unknown } | undefined;
    for (const event of events) {
      try {
        handle(event);
      } catch (error) {
        thrown ??= { error };
      }
    }
    if (thrown !== undefined) throw thrown.error;
  };

  const created = createNative(rtc, config.stun, drain);
  native = created.native;
  const peer = native;
  /** `rpcEvent`: "async" when "rpc" itself was closed, which a W3C channel reports. */
  const closePeer = (rpcEvent: "async" | "silent") => {
    if (ended) return;
    ended = true;
    failedFired = true;
    rpc.closed(rpcEvent);
    http?.closed("silent");
    peer.close();
  };
  const rpc = new NativeChannel(peer, RPC, () => closePeer("async"));
  let http: NativeChannel | undefined;
  if (missedReady) drain();

  return {
    channel: rpc,
    httpChannel: () => http,
    createOffer: async () => {
      peer.startGathering();
      await RtcPeer.gathered(
        {
          complete: () => gatherComplete,
          hasSrflx: () => srflx,
          onChange: (listener) => void gatherListeners.push(listener),
        },
        created.stun,
      );
      return await peer.finishOffer();
    },
    acceptAnswer: async (sdp) => peer.acceptAnswer(sdp),
    // str0m enforces the answer's SDP fingerprint itself.
    remoteCertificates: () => "unsupported",
    onFailed: (listener) => void failedListeners.push(listener),
    path: async () => {
      if (ended) return undefined;
      try {
        const path = await peer.selectedPath();
        return path === undefined ? undefined : RtcPeer.rtcPathOf(pathStats(path));
      } catch {
        return undefined;
      }
    },
    close: () => closePeer("silent"),
  };
};

export const layer = (rtc: F10Rtc) =>
  Layer.succeed(
    RtcPeer.RtcPeerFactory,
    RtcPeer.RtcPeerFactory.of({ create: (config) => makeNativeRtcPeer(rtc, config) }),
  );
