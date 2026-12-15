// The only module that imports werift, so moving to node-datachannel touches this file alone.
import { type DataChannelLike, DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import { filterCandidates } from "@t3tools/shared/rtc/sdp";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { RTCPeerConnection } from "werift";

/** werift's own errors can quote SDP lines, so only the stage and an outcome are kept. */
export class RtcPeerError extends Schema.TaggedError<RtcPeerError>()("RtcPeerError", {
  stage: Schema.Literals(["answer", "connect"]),
  reason: Schema.Literals(["failed", "timeout", "closed"]),
}) {
  override get message() {
    return `RTC peer ${this.stage} ${this.reason}`;
  }
}

export interface RtcPeer {
  /** Host candidates only, filtered for size. */
  readonly answerSdp: string;
  /** The client's data channel once it is open, read from the moment werift handed it over. */
  readonly channel: Effect.Effect<DataChannelWebSocket, RtcPeerError>;
}

/** Gathering host candidates takes milliseconds; the bound only guards a stuck peer. */
const GATHER_TIMEOUT = Duration.seconds(5);
/** From the answer until the client's channel opens. */
const CONNECT_TIMEOUT = Duration.seconds(30);

/**
 * Every peer goes through here. werift asks stun.l.google.com unless told not to, and then
 * waits 5 s for it; phase 1 has no STUN or TURN, so the ICE server list stays empty.
 */
const newPeerConnection = () =>
  new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });

export class RtcPeers extends Context.Service<
  RtcPeers,
  {
    /** Answers an offer. The peer lives until the caller's scope closes. */
    readonly answer: (offerSdp: string) => Effect.Effect<RtcPeer, RtcPeerError, Scope.Scope>;
  }
>()("t3/rtc/RtcPeers") {}

const answer = Effect.fn("RtcPeers.answer")(function* (offerSdp: string) {
  const pc = yield* Effect.acquireRelease(Effect.sync(newPeerConnection), (pc) =>
    Effect.promise(() => pc.close().catch(() => undefined)),
  );
  const opened = yield* Deferred.make<DataChannelWebSocket, RtcPeerError>();
  let served = false;
  pc.onDataChannel.subscribe((dc) => {
    const channel = dc as unknown as DataChannelLike;
    // The client opens exactly one channel; a second one is not ours to serve.
    if (served) {
      channel.close();
      return;
    }
    served = true;
    // Wrapped now, not once `opened` resumes a fiber: the client's first frame can follow `open`
    // in the same tick, and werift does not keep messages nobody listens to.
    const socket = new DataChannelWebSocket(channel);
    if (socket.readyState === WebSocket.OPEN) Deferred.doneUnsafe(opened, Effect.succeed(socket));
    else socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.succeed(socket)));
  });
  pc.connectionStateChange.subscribe((state) => {
    if (state === "failed" || state === "closed") {
      Deferred.doneUnsafe(
        opened,
        Effect.fail(
          new RtcPeerError({ stage: "connect", reason: state === "failed" ? "failed" : "closed" }),
        ),
      );
    }
  });

  yield* Effect.tryPromise({
    try: async () => {
      // Same filter as the client's: an unreachable candidate in a verified offer is only noise.
      await pc.setRemoteDescription({
        type: "offer",
        sdp: filterCandidates(offerSdp, Number.POSITIVE_INFINITY),
      });
      await pc.setLocalDescription(await pc.createAnswer());
    },
    catch: () => new RtcPeerError({ stage: "answer", reason: "failed" }),
  });
  if (pc.iceGatheringState !== "complete") {
    yield* Effect.callback<void>((resume) => {
      const subscription = pc.iceGatheringStateChange.subscribe((state) => {
        if (state === "complete") resume(Effect.void);
      });
      if (pc.iceGatheringState === "complete") resume(Effect.void);
      return Effect.sync(() => subscription.unSubscribe());
    }).pipe(
      Effect.timeoutOrElse({
        duration: GATHER_TIMEOUT,
        orElse: () => Effect.fail(new RtcPeerError({ stage: "answer", reason: "timeout" })),
      }),
    );
  }
  const local = pc.localDescription;
  if (!local) return yield* new RtcPeerError({ stage: "answer", reason: "failed" });
  return {
    answerSdp: filterCandidates(local.sdp),
    channel: Deferred.await(opened).pipe(
      Effect.timeoutOrElse({
        duration: CONNECT_TIMEOUT,
        orElse: () => Effect.fail(new RtcPeerError({ stage: "connect", reason: "timeout" })),
      }),
    ),
  } satisfies RtcPeer;
});

export const layer = Layer.succeed(RtcPeers, { answer });
