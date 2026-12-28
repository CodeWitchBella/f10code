import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layerW3c, RtcPeerFactory, rtcPathOf } from "./peer.ts";

const stats = (
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  select: "transport" | "selected" | "nominated" = "transport",
) => [
  ...(select === "transport" ? [{ id: "T", type: "transport", selectedCandidatePairId: "P" }] : []),
  { id: "X", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R" },
  {
    id: "P",
    type: "candidate-pair",
    localCandidateId: "L",
    remoteCandidateId: "R",
    ...(select === "selected" ? { selected: true } : {}),
    ...(select === "nominated" ? { nominated: true, state: "succeeded" } : {}),
  },
  { id: "L", type: "local-candidate", ...local },
  { id: "R", type: "remote-candidate", ...remote },
];

describe("rtcPathOf", () => {
  it.each([
    ["host to host", { candidateType: "host" }, { candidateType: "host" }, "direct"],
    [
      "srflx on either side",
      { candidateType: "host" },
      { candidateType: "srflx" },
      "nat-traversal",
    ],
    [
      "prflx on a LAN",
      { candidateType: "prflx", address: "192.168.1.20" },
      { candidateType: "host" },
      "direct",
    ],
    [
      "prflx on a tailnet",
      { candidateType: "host" },
      { candidateType: "prflx", address: "fd7a:115c:a1e0::1" },
      "direct",
    ],
    [
      "prflx with a redacted address",
      { candidateType: "host" },
      { candidateType: "prflx", address: "" },
      "direct",
    ],
    [
      "prflx at a public address",
      { candidateType: "prflx", address: "203.0.113.7" },
      { candidateType: "host" },
      "nat-traversal",
    ],
  ] as const)("%s", (_case, local, remote, path) => {
    expect(rtcPathOf(stats(local, remote))).toBe(path);
  });

  it.each(["selected", "nominated"] as const)(
    "falls back to the %s pair without selectedCandidatePairId (Firefox)",
    (select) => {
      expect(rtcPathOf(stats({ candidateType: "srflx" }, { candidateType: "host" }, select))).toBe(
        "nat-traversal",
      );
    },
  );

  it.each([
    ["a mapped private IPv4", "::ffff:192.168.1.20", "direct"],
    ["a mapped public IPv4", "::ffff:203.0.113.7", "nat-traversal"],
    ["the unspecified IPv4", "0.0.0.0", "direct"],
    ["a benchmarking IPv4", "198.19.255.1", "direct"],
    ["an IETF-assigned IPv4", "192.0.0.8", "direct"],
    ["the IPv4 just past those", "198.20.0.1", "nat-traversal"],
  ] as const)("reads prflx at %s by its IPv4", (_case, address, path) => {
    expect(rtcPathOf(stats({ candidateType: "host" }, { candidateType: "prflx", address }))).toBe(
      path,
    );
  });

  it("can't tell without a selected pair", () => {
    expect(rtcPathOf([{ id: "L", type: "local-candidate", candidateType: "srflx" }])).toBe(
      undefined,
    );
  });
});

const HOST = "a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host\r\n";
const SRFLX =
  "a=candidate:2 1 udp 1686052607 203.0.113.7 50000 typ srflx raddr 0.0.0.0 rport 0\r\n";
const MDNS =
  "a=candidate:3 1 udp 2122260223 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.local 50001 typ host\r\n";

/** Gathers one host candidate when the offer is set; the test adds the rest. */
class FakePeerConnection {
  static last: FakePeerConnection | undefined;
  localDescription: { sdp: string } | null = null;
  iceGatheringState = "new";
  connectionState = "new";
  sctp = null;
  private readonly listeners = new Map<string, Array<() => void>>();
  constructor() {
    FakePeerConnection.last = this;
  }
  readonly channels: Array<string> = [];
  createDataChannel(label: string) {
    this.channels.push(label);
    return {
      binaryType: "",
      readyState: "open",
      addEventListener: (type: string, listener: () => void) => {
        if (type === "open") listener();
      },
    } as never;
  }
  createOffer() {
    return Promise.resolve({ type: "offer", sdp: "v=0\r\n" });
  }
  setLocalDescription() {
    this.iceGatheringState = "gathering";
    this.localDescription = { sdp: `v=0\r\n${HOST}` };
    return Promise.resolve();
  }
  setRemoteDescription() {
    return Promise.resolve();
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((value) => value !== listener),
    );
  }
  getStats() {
    return Promise.resolve({ values: () => [] });
  }
  close() {}
  addCandidate(line: string) {
    this.localDescription = { sdp: `${this.localDescription!.sdp}${line}` };
    for (const listener of this.listeners.get("icecandidate") ?? []) listener();
  }
}

describe("createOffer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const advance = (ms: number) => Effect.promise(() => vi.advanceTimersByTimeAsync(ms));
  const offer = Effect.fn(function* (stun: string | undefined) {
    const factory = yield* RtcPeerFactory;
    const peer = factory.create({ stun });
    let sdp: string | undefined;
    void peer.createOffer().then((value) => {
      sdp = value;
    });
    return () => sdp;
  });

  it.effect(
    "with STUN, goes out shortly after the first srflx, with candidates gathered meanwhile",
    () =>
      Effect.gen(function* () {
        const sdp = yield* offer("stun:stun.example.org:443");
        yield* advance(200);
        expect(sdp()).toBeUndefined();
        FakePeerConnection.last!.addCandidate(SRFLX);
        yield* advance(50);
        expect(sdp()).toBeUndefined();
        FakePeerConnection.last!.addCandidate(MDNS);
        yield* advance(50);
        expect(sdp()).toBe(`v=0\r\n${HOST}${SRFLX}${MDNS}`);
      }).pipe(Effect.provide(layerW3c(FakePeerConnection))),
  );

  it.effect("with STUN, a srflx just before the bound does not extend it", () =>
    Effect.gen(function* () {
      const sdp = yield* offer("stun:stun.example.org:443");
      yield* advance(1_450);
      FakePeerConnection.last!.addCandidate(SRFLX);
      yield* advance(50);
      expect(sdp()).toBe(`v=0\r\n${HOST}${SRFLX}`);
    }).pipe(Effect.provide(layerW3c(FakePeerConnection))),
  );

  it.effect("with an unreachable STUN server, goes out after the short bound with the hosts", () =>
    Effect.gen(function* () {
      const sdp = yield* offer("stun:stun.example.org:443");
      yield* advance(1_499);
      expect(sdp()).toBeUndefined();
      yield* advance(1);
      expect(sdp()).toBe(`v=0\r\n${HOST}`);
    }).pipe(Effect.provide(layerW3c(FakePeerConnection))),
  );

  it.effect("without STUN, waits for gathering to complete", () =>
    Effect.gen(function* () {
      const sdp = yield* offer(undefined);
      yield* advance(1_500);
      expect(sdp()).toBeUndefined();
      yield* advance(3_500);
      expect(sdp()).toBe(`v=0\r\n${HOST}`);
    }).pipe(Effect.provide(layerW3c(FakePeerConnection))),
  );
});

describe("channels", () => {
  it.effect("a guest's peer has only http, which the environment allows it", () =>
    Effect.gen(function* () {
      const factory = yield* RtcPeerFactory;
      const guest = factory.create({ guest: true });
      expect(guest.authChannel?.()).toBeUndefined();
      expect(guest.httpChannel()).toBe(guest.channel);
      expect(FakePeerConnection.last!.channels).toEqual(["http"]);

      factory.create({});
      expect(FakePeerConnection.last!.channels).toEqual(["rpc", "http"]);
    }).pipe(Effect.provide(layerW3c(FakePeerConnection))),
  );
});
