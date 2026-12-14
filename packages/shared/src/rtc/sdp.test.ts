import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { encodeFrameBody, NTFY_MAX_BODY_BYTES } from "./protocol.ts";
import { filterCandidates } from "./sdp.ts";

const candidate = (address: string, index: number) =>
  `a=candidate:${index} 1 udp ${2122317823 - index} ${address} ${50000 + index} typ host generation 0 ufrag 0392`;

// A werift answer on a host with LAN, Tailscale and private IPv6, plus addresses it must drop.
const sdpWith = (addresses: ReadonlyArray<string>) =>
  [
    "v=0",
    "o=- 25437661 0 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    ...addresses.map(candidate),
    "a=end-of-candidates",
    "a=ice-ufrag:0392",
    "a=fingerprint:sha-256 C6:89:EF:B7:9D:B5:99:2C:46:F5:B4:D4:FA:75:36:48:EF:3F:09:F7:04:F1:24:C5:6C:34:80:93:01:80:61:30",
    "a=setup:active",
    "",
  ].join("\r\n");

const addressesOf = (sdp: string) =>
  sdp
    .split("\r\n")
    .filter((line) => line.startsWith("a=candidate:"))
    .map((line) => line.split(" ")[4]);

describe("rtc sdp", () => {
  it("keeps reachable candidates and drops loopback and link-local", () => {
    const kept = [
      "192.168.68.66",
      "100.126.249.75",
      "fd0b:7ca8:ae6f:9c2e:db53:5b20:d806:2cd0",
      "fd7a:115c:a1e0::a239:f94b",
      "2001:db8::1",
      "203.0.113.7",
      "5325d5b9-5700-4e71-a3e0-cded0dfdf3bb.local",
    ];
    const dropped = [
      "127.0.0.1",
      "::1",
      "169.254.10.2",
      "fe80::1c2b:3aff:fe4d:5e6f",
      "::ffff:127.0.0.1",
      "0.0.0.0",
    ];
    const filtered = filterCandidates(
      sdpWith([...dropped.slice(0, 3), ...kept, ...dropped.slice(3)]),
    );
    assert.deepStrictEqual(addressesOf(filtered), kept);
    assert.include(
      filtered,
      "a=end-of-candidates\r\na=ice-ufrag:0392\r\na=fingerprint:sha-256 C6:89",
    );
  });

  it("caps candidates at eight in priority order", () => {
    const addresses = Array.from({ length: 12 }, (_, index) => `10.0.0.${index + 1}`);
    assert.deepStrictEqual(
      addressesOf(filterCandidates(sdpWith(addresses))),
      addresses.slice(0, 8),
    );
  });

  it.effect("refuses a frame whose ntfy body would exceed the limit", () =>
    Effect.gen(function* () {
      const largest = Math.floor((NTFY_MAX_BODY_BYTES * 3) / 4);
      assert.lengthOf(yield* encodeFrameBody(new Uint8Array(largest)), NTFY_MAX_BODY_BYTES);
      const error = yield* Effect.flip(encodeFrameBody(new Uint8Array(largest + 1)));
      assert.strictEqual(error.reason, "oversized");
    }),
  );
});
