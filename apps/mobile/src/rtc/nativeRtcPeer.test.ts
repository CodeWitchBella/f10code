import type { F10Rtc, F10RtcEvent, F10RtcPath, F10RtcPeer } from "@t3tools/mobile-f10-rtc-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeNativeRtcPeer } from "./nativeRtcPeer";

const event = (kind: F10RtcEvent["kind"], channel: number, extra: Partial<F10RtcEvent> = {}) =>
  ({ kind, channel, srflx: false, complete: false, ...extra }) as F10RtcEvent;

function fakeRtc(path?: F10RtcPath) {
  let onReady = () => {};
  const queue: Array<F10RtcEvent> = [];
  const peer = {
    startGathering: vi.fn(),
    finishOffer: vi.fn(async () => "offer"),
    acceptAnswer: vi.fn(),
    openChannel: vi.fn(),
    sendText: vi.fn(),
    sendBinary: vi.fn((_channel: number, data: ArrayBuffer, offset: number, length: number) =>
      sent.push(Array.from(new Uint8Array(data, offset, length))),
    ),
    bufferedAmount: vi.fn(() => 0),
    setBufferedAmountLowThreshold: vi.fn(),
    selectedPath: vi.fn(async () => path),
    takeEvents: vi.fn(() => queue.splice(0)),
    close: vi.fn(),
    dispose: vi.fn(),
  };
  const sent: Array<Array<number>> = [];
  const rtc = {
    createPeer: (_stun: string | undefined, ready: () => void) => {
      onReady = ready;
      return peer as unknown as F10RtcPeer;
    },
  } as unknown as F10Rtc;
  const emit = (...events: Array<F10RtcEvent>) => {
    queue.push(...events);
    onReady();
  };
  return { rtc, peer, emit, sent };
}

describe("makeNativeRtcPeer", () => {
  it("opens http after rpc and sends only a view's bytes, never an empty message", () => {
    const { rtc, peer, emit, sent } = fakeRtc();
    const rtcPeer = makeNativeRtcPeer(rtc, {});
    emit(event("open", 1));
    expect(peer.openChannel).toHaveBeenCalledWith(2);
    emit(event("open", 2));
    const http = rtcPeer.httpChannel()!;
    expect(http.readyState).toBe("open");

    const big = new Uint8Array(64).map((_, i) => i);
    http.send(big.subarray(10, 20));
    expect(sent).toEqual([[10, 11, 12, 13, 14, 15, 16, 17, 18, 19]]);
    http.send(new Uint8Array(0));
    rtcPeer.channel.send("");
    expect(peer.sendBinary).toHaveBeenCalledTimes(1);
    expect(peer.sendText).not.toHaveBeenCalled();
  });

  it("delivers the whole batch and frees the peer even when a listener throws", () => {
    const { rtc, peer, emit } = fakeRtc();
    const rtcPeer = makeNativeRtcPeer(rtc, {});
    const failed = vi.fn();
    const closed = vi.fn();
    rtcPeer.onFailed(failed);
    rtcPeer.channel.addEventListener("message", () => {
      throw new Error("listener bug");
    });
    rtcPeer.channel.addEventListener("close", closed);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    emit(
      event("open", 1),
      event("message", 1, { text: "hi" }),
      event("channelclosed", 1),
      event("closed", 0),
    );
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
    expect(closed).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
    expect(peer.dispose).toHaveBeenCalledOnce();
  });

  it("treats http failing to open as the peer ending, not an error", () => {
    const { rtc, peer, emit } = fakeRtc();
    const rtcPeer = makeNativeRtcPeer(rtc, {});
    const failed = vi.fn();
    rtcPeer.onFailed(failed);
    peer.openChannel.mockImplementation(() => {
      throw new Error("closed");
    });
    emit(event("open", 1), event("channelclosed", 1), event("closed", 0));
    expect(peer.close).toHaveBeenCalledOnce();
    expect(rtcPeer.httpChannel()).toBeUndefined();
    expect(rtcPeer.channel.readyState).toBe("closed");
    expect(failed).toHaveBeenCalledOnce();
    expect(peer.dispose).toHaveBeenCalledOnce();
  });

  it("closing rpc closes the peer and reports close like a W3C channel, after the call", async () => {
    const { rtc, peer, emit } = fakeRtc();
    const rtcPeer = makeNativeRtcPeer(rtc, {});
    emit(event("open", 1));
    const closed = vi.fn();
    const failed = vi.fn();
    rtcPeer.channel.addEventListener("close", closed);
    rtcPeer.onFailed(failed);
    rtcPeer.channel.close();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(closed).toHaveBeenCalledOnce();
    emit(event("channelclosed", 1), event("closed", 0));
    expect(failed).not.toHaveBeenCalled();
    expect(peer.dispose).toHaveBeenCalledOnce();
  });

  it("opens f10-auth once on demand after rpc and closes it with the peer", () => {
    const { rtc, peer, emit } = fakeRtc();
    const rtcPeer = makeNativeRtcPeer(rtc, {});
    expect(rtcPeer.authChannel?.()).toBeUndefined();
    emit(event("open", 1));
    const auth = rtcPeer.authChannel!()!;
    expect(rtcPeer.authChannel!()).toBe(auth);
    expect(peer.openChannel.mock.calls).toEqual([[2], [3]]);

    const received: Array<unknown> = [];
    auth.addEventListener("message", (message) => received.push(message));
    emit(event("open", 3), event("message", 3, { text: '{"v":1}' }));
    expect(auth.readyState).toBe("open");
    expect(received).toEqual([{ type: "message", data: '{"v":1}' }]);
    auth.send("{}");
    expect(peer.sendText).toHaveBeenCalledWith(3, "{}");

    emit(event("channelclosed", 1), event("channelclosed", 3), event("closed", 0));
    expect(auth.readyState).toBe("closed");
  });

  it("types the selected pair's path", async () => {
    const end = (type: "host" | "srflx", address: string) => ({ type, address, port: 1 });
    const direct = fakeRtc({
      local: end("host", "192.168.1.2"),
      remote: end("host", "192.168.1.3"),
    });
    expect(await makeNativeRtcPeer(direct.rtc, {}).path()).toBe("direct");
    const nat = fakeRtc({ local: end("srflx", "203.0.113.4"), remote: end("host", "192.168.1.3") });
    expect(await makeNativeRtcPeer(nat.rtc, {}).path()).toBe("nat-traversal");
  });
});
