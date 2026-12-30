import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  compressPublicKey,
  encodeFrameBody,
  generateRtcKeys,
  NTFY_MAX_BODY_BYTES,
  pinnedKeysFromLink,
  randomId,
  sealMessage,
} from "./protocol.ts";
import { filterCandidates, fitSdp, RTC_MAX_REMOTE_CANDIDATES } from "./sdp.ts";

const host = (address: string, index: number, component = 1) =>
  `a=candidate:${709151866 + index} ${component} udp 2130706431 ${address} ${50000 + index} typ host ufrag FlCoTVqoOpVGdydz generation 0`;
const srflx = (address: string, index: number) =>
  `a=candidate:${1694498815 + index} 1 udp 1694498815 ${address} ${60000 + index} typ srflx raddr 0.0.0.0 rport ${50000 + index} ufrag FlCoTVqoOpVGdydz generation 0`;

/** A Pion answer: Pion lists every candidate for components 1 and 2, in no priority order. */
const pionSdp = (candidates: ReadonlyArray<string>) =>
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
    ...candidates,
    "a=end-of-candidates",
    "",
  ].join("\r\n");
const hostSdp = (addresses: ReadonlyArray<string>) =>
  pionSdp(addresses.flatMap((address, index) => [host(address, index), host(address, index, 2)]));

const candidateLines = (sdp: string) =>
  sdp.split("\r\n").filter((line) => line.startsWith("a=candidate:"));
const addressesOf = (sdp: string) => candidateLines(sdp).map((line) => line.split(" ")[4]);

const ENV = EnvironmentId.make("6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b");
const NOW = 1_800_000_000_000;

/** Seals a pair-answer around `sdp` as the environment does, and returns its kept SDP. */
const sealPairAnswer = (sdp: string, extra: { readonly stun?: string; readonly name?: string }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const env = yield* generateRtcKeys();
    const client = yield* generateRtcKeys();
    const payload = fitSdp({
      v: 1 as const,
      env: ENV,
      kid: env.kid,
      iat: NOW,
      nonce: randomId(),
      re: randomId(),
      srv: { op: 99_999, sv: "0.0.130-nightly.20261218.1234+g72ecee8226" },
      typ: "pair-answer" as const,
      sdp,
      ...extra,
      keys: env.publicKeys,
      mb: `f10-in-${"p".repeat(32)}-${randomId()}`,
    });
    const frame = yield* sealMessage({
      payload,
      sender: env,
      // As the environment holds them after verifying the pair-offer.
      recipient: Option.getOrThrow(
        pinnedKeysFromLink({
          sig: Option.getOrThrow(compressPublicKey(client.publicKeys.sig)),
          kem: Option.getOrThrow(compressPublicKey(client.publicKeys.kem)),
        }),
      ),
      pairingCode: "23456789ABCD",
    });
    const body = yield* encodeFrameBody(frame);
    return { sdp: payload.sdp, bodyBytes: body.length };
  });

describe("rtc sdp", () => {
  it("keeps reachable component-1 candidates, trimmed, and drops unreachable addresses", () => {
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
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:a9fe:1",
      "0.0.0.0",
      "::",
      "224.0.0.251",
      "ff02::fb",
      "255.255.255.255",
      "010.0.0.1",
      "0x7f000001",
      "2130706433",
      "1::2::3",
    ];
    const filtered = filterCandidates(
      hostSdp([...dropped.slice(0, 3), ...kept, ...dropped.slice(3)]),
      { count: 100 },
    );
    assert.deepStrictEqual(addressesOf(filtered), kept);
    assert.isTrue(candidateLines(filtered).every((line) => line.split(" ")[1] === "1"));
    assert.isTrue(candidateLines(filtered).every((line) => line.endsWith(" typ host")));
    assert.include(filtered, "a=ice-pwd:owuoLVZmdHUuYDnMDkKPZvHbPjHCpSqn\r\na=candidate:");
    assert.isTrue(filtered.endsWith(" typ host\r\na=end-of-candidates\r\n"));
  });

  it("keeps loopback, first, only when allowed", () => {
    const sdp = hostSdp(["192.168.68.66", "127.0.0.1", "169.254.10.2", "::1", "::ffff:127.0.0.1"]);
    assert.deepStrictEqual(addressesOf(filterCandidates(sdp, { count: 100 })), ["192.168.68.66"]);
    assert.deepStrictEqual(
      addressesOf(filterCandidates(sdp, { count: 2 }, { allowLoopback: true })),
      ["127.0.0.1", "::1"],
    );
    assert.deepStrictEqual(
      addressesOf(filterCandidates(sdp, { count: 100 }, { allowLoopback: true })),
      ["192.168.68.66", "127.0.0.1", "::1", "::ffff:127.0.0.1"],
    );
  });

  it("ranks srflx first, then hosts by reach across families, bridges and extra IPv6 last", () => {
    const sdp = pionSdp([
      host("2001:db8:1::10", 0),
      host("2001:db8:1::11", 1),
      host("172.17.0.1", 2),
      host("192.168.1.20", 3),
      host("192.168.1.20", 3),
      host("2001:db8:2::20", 4),
      host("100.101.102.103", 5),
      `a=candidate:9 1 tcp 1518280447 192.168.1.30 9 typ host tcptype passive`,
      srflx("203.0.113.1", 6),
      srflx("::ffff:e000:1", 7),
      host("fd7a:115c:a1e0::1", 8),
    ]);
    assert.deepStrictEqual(addressesOf(filterCandidates(sdp, { count: 100 })), [
      "2001:db8:1::10",
      "2001:db8:1::11",
      "172.17.0.1",
      "192.168.1.20",
      "2001:db8:2::20",
      "100.101.102.103",
      "203.0.113.1",
      "fd7a:115c:a1e0::1",
    ]);
    // srflx, then LAN and Tailscale (IPv4 and IPv6 in turn), then global IPv6, the bridge, and
    // the second address of 2001:db8:1::/64.
    assert.deepStrictEqual(addressesOf(filterCandidates(sdp, { count: 4 })), [
      "192.168.1.20",
      "100.101.102.103",
      "203.0.113.1",
      "fd7a:115c:a1e0::1",
    ]);
    assert.deepStrictEqual(addressesOf(filterCandidates(sdp, { count: 6 })), [
      "2001:db8:1::10",
      "192.168.1.20",
      "2001:db8:2::20",
      "100.101.102.103",
      "203.0.113.1",
      "fd7a:115c:a1e0::1",
    ]);
    assert.isAbove(RTC_MAX_REMOTE_CANDIDATES, 8);
  });

  it.effect("fits a dual-stack laptop's answer (Wi-Fi, Ethernet, Tailscale, Docker)", () =>
    Effect.gen(function* () {
      const useful = [
        "192.168.1.23", // Ethernet
        "192.168.1.57", // Wi-Fi
        "100.84.21.117", // Tailscale
        "fd7a:115c:a1e0::4f01:1575",
        "2a02:8308:a084:1d00:3e7c:3fff:fe1a:2b3c", // Ethernet, stable
        "2a02:8308:a084:1d01:1f2e:9c4b:77d1:a0e2", // Wi-Fi, on another /64
      ];
      const addresses = [
        "2a02:8308:a084:1d00:6d3b:12aa:c0f1:9e47", // temporary addresses of the same /64
        "2a02:8308:a084:1d00:91c4:5b7e:2d08:f3a1",
        "2a02:8308:a084:1d00:b2d9:44c6:8e13:7a05",
        "fd0b:7ca8:ae6f:9c2e:db53:5b20:d806:2cd0",
        "172.17.0.1",
        "fe80::3e7c:3fff:fe1a:2b3c",
        ...useful,
      ];
      const { sdp, bodyBytes } = yield* sealPairAnswer(
        pionSdp([
          srflx("198.51.100.23", 20),
          ...addresses.flatMap((address, index) => [host(address, index), host(address, index, 2)]),
        ]),
        { stun: "stun:stun.f10code.app:443", name: "Studio laptop" },
      );
      const kept = addressesOf(sdp);
      for (const address of [...useful, "198.51.100.23"]) assert.include(kept, address);
      assert.isAtMost(bodyBytes, NTFY_MAX_BODY_BYTES);
    }),
  );

  it.effect("fits a maximal pair-answer, keeping its srflx candidate", () =>
    Effect.gen(function* () {
      const ipv6 = (index: number) =>
        `2001:0db8:85a3:${index.toString(16).padStart(4, "0")}:8a2e:0370:7334:abcd`;
      const { sdp, bodyBytes } = yield* sealPairAnswer(
        pionSdp([
          ...Array.from({ length: 40 }, (_, index) => host(ipv6(index), index)),
          srflx(ipv6(99), 99),
        ]),
        {
          stun: `stun:${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}:65535`,
          name: "ř".repeat(120),
        },
      );
      assert.include(addressesOf(sdp), ipv6(99));
      assert.isAbove(candidateLines(sdp).length, 1);
      assert.isAtMost(bodyBytes, NTFY_MAX_BODY_BYTES);
    }),
  );
});
