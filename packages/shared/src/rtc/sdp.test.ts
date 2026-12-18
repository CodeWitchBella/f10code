import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { encodeFrameBody, NTFY_MAX_BODY_BYTES } from "./protocol.ts";
import { filterCandidates, RTC_CANDIDATES_UNCAPPED } from "./sdp.ts";

// Pion lists every host candidate for components 1 and 2; only component 1 is kept.
const candidates = (address: string, index: number) =>
  [1, 2].map(
    (component) =>
      `a=candidate:${709151866 + index} ${component} udp 2130706431 ${address} ${50000 + index} typ host ufrag FlCoTVqoOpVGdydz generation 0`,
  );

// A Pion answer on a host with LAN, Tailscale and private IPv6, plus addresses it must drop.
const sdpWith = (addresses: ReadonlyArray<string>) =>
  [
    "v=0",
    "o=- 7411898133406114262 1797366681 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=msid-semantic:WMS *",
    "a=fingerprint:sha-256 28:C7:83:30:B6:8C:33:64:06:BD:29:4D:F9:B2:CC:DD:01:9B:EB:B7:C1:FC:87:A9:33:FF:EF:EA:B3:32:60:05",
    "a=extmap-allow-mixed",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=setup:active",
    "a=mid:0",
    "a=sendrecv",
    "a=sctp-port:5000",
    "a=max-message-size:262144",
    "a=ice-ufrag:FlCoTVqoOpVGdydz",
    "a=ice-pwd:owuoLVZmdHUuYDnMDkKPZvHbPjHCpSqn",
    ...addresses.flatMap(candidates),
    "a=end-of-candidates",
    "",
  ].join("\r\n");

const candidateLines = (sdp: string) =>
  sdp.split("\r\n").filter((line) => line.startsWith("a=candidate:"));
const addressesOf = (sdp: string) => candidateLines(sdp).map((line) => line.split(" ")[4]);

describe("rtc sdp", () => {
  it("keeps reachable component-1 candidates and drops loopback and link-local", () => {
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
      RTC_CANDIDATES_UNCAPPED,
    );
    assert.deepStrictEqual(addressesOf(filtered), kept);
    assert.isTrue(candidateLines(filtered).every((line) => line.split(" ")[1] === "1"));
    assert.include(filtered, "a=ice-pwd:owuoLVZmdHUuYDnMDkKPZvHbPjHCpSqn\r\na=candidate:");
    assert.isTrue(filtered.endsWith(" generation 0\r\na=end-of-candidates\r\n"));
  });

  it("caps each candidate type by priority, not SDP order, and drops TCP", () => {
    const line = (address: string, type: string, priority: number, transport = "udp") =>
      `a=candidate:1 1 ${transport} ${priority} ${address} 50000 typ ${type}${type === "host" ? "" : " raddr 0.0.0.0 rport 50000"}`;
    const hosts = Array.from({ length: 6 }, (_, index) => `10.0.0.${index + 1}`);
    const sdp = [
      "v=0",
      // Pion lists udp6 before udp4 at random, and an ordinary host can have many addresses.
      line("2001:db8::9", "srflx", 1_694_498_815),
      ...hosts.map((address, index) => line(address, "host", 2_130_706_431 - index)),
      line("192.168.1.5", "host", 2_130_706_431, "tcp"),
      line("198.51.100.1", "prflx", 1_853_824_767),
      line("203.0.113.1", "srflx", 1_694_498_815),
      line("203.0.113.2", "srflx", 1_694_498_814),
      line("198.51.100.7", "relay", 16_777_215),
      "",
    ].join("\r\n");
    assert.deepStrictEqual(addressesOf(filterCandidates(sdp)), [
      "2001:db8::9",
      ...hosts.slice(0, 4),
      "203.0.113.1",
      "198.51.100.7",
    ]);
    assert.lengthOf(candidateLines(filterCandidates(sdp, RTC_CANDIDATES_UNCAPPED)), 10);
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
