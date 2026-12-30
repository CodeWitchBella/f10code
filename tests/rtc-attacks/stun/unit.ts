// No servers: the production candidate filter on a hostile browser-style SDP (B3) and the
// production RtcGatewaySettingsPatch / isRtcStunUrl on hostile STUN URLs (E1). Prints result lines.
import { isRtcStunUrl, rtcStunUrlProblem } from "@t3tools/contracts/rtc";
import { RtcGatewaySettingsPatch } from "@t3tools/contracts/rtcAuth";
import { filterCandidates, fitSdp, RTC_MAX_REMOTE_CANDIDATES } from "@t3tools/shared/rtc/sdp";
import { NTFY_MAX_BODY_BYTES, MAX_PAYLOAD_BYTES } from "@t3tools/shared/rtc/protocol";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

export const lines: string[] = [];
const row = (name: string, expected: string, observed: string, pass: boolean) => {
  const l = `${name} | ${expected} | ${observed} | ${pass ? "PASS" : "FAIL"}`;
  lines.push(l);
  console.log(l);
};

// ---------------------------------------------------------------- B3
const head = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa",
  "a=fingerprint:sha-256 " + Array(32).fill("AB").join(":"),
  "a=setup:actpass",
  "a=mid:0",
  "a=sctp-port:5000",
];
const cand = (
  f: number,
  comp: number,
  proto: string,
  prio: number,
  addr: string,
  port: number,
  typ: string,
  extra = "",
) =>
  `a=candidate:${f} ${comp} ${proto} ${prio} ${addr} ${port} typ ${typ}${extra} generation 0 ufrag abcd network-id 1 network-cost 10`;
export const hostileSdp = (hosts: number) => {
  const c: string[] = [];
  // Top priority for both, or the size limit drops them before the filter matters.
  c.push(cand(1, 1, "tcp", 2130706431, "192.168.1.5", 9, "host", " tcptype active"));
  c.push(
    cand(2, 1, "udp", 2122260223, "3b9a1f0e-1111-2222-3333-444455556666.local", 50000, "host"),
  );
  c.push(cand(3, 1, "udp", 2122260223, "127.0.0.1", 50001, "host"));
  c.push(cand(4, 1, "udp", 2122260223, "169.254.3.3", 50002, "host"));
  c.push(cand(5, 1, "udp", 2122260223, "fe80::1", 50003, "host"));
  c.push(cand(6, 2, "udp", 2130706430, "192.168.1.5", 50004, "host"));
  for (let i = 0; i < 6; i++)
    c.push(
      cand(
        10 + i,
        1,
        "udp",
        1686052607,
        `198.51.100.${i + 1}`,
        40000 + i,
        "srflx",
        " raddr 192.168.1.5 rport 50000",
      ),
    );
  c.push(cand(20, 1, "udp", 1845501695, "198.51.100.50", 40050, "prflx"));
  c.push(
    cand(21, 1, "udp", 41885439, "203.0.113.9", 3478, "relay", " raddr 198.51.100.1 rport 40000"),
  );
  c.push(
    cand(22, 1, "udp", 41885438, "203.0.113.10", 3478, "relay", " raddr 198.51.100.1 rport 40000"),
  );
  for (let i = 0; i < hosts; i++)
    c.push(
      cand(
        100 + i,
        1,
        "udp",
        2122260223 - i,
        `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`,
        50100 + i,
        "host",
      ),
    );
  return [...head, ...c, ""].join("\r\n");
};
const types = (sdp: string) => {
  const out: Record<string, number> = {};
  for (const l of sdp.split(/\r?\n/).filter((l) => l.startsWith("a=candidate:"))) {
    const f = l.split(" ");
    const k = `${f[2]!.toLowerCase()}/${f[7]}${f[1] === "2" ? "/c2" : ""}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
export const bad = (sdp: string) =>
  sdp
    .split(/\r?\n/)
    .filter((l) => l.startsWith("a=candidate:"))
    .filter((l) => {
      const f = l.split(" ");
      return (
        f[1] !== "1" ||
        f[5] === "50004" /* component 2, however it is rewritten */ ||
        f[2]!.toLowerCase() !== "udp" ||
        f[7] === "prflx" ||
        /^(127\.|169\.254\.|fe80:)/i.test(f[4]!) ||
        /generation|ufrag|network-id|network-cost/.test(l)
      );
    });
{
  const sdp = hostileSdp(60);
  const payload = fitSdp({
    v: 1,
    typ: "pair-offer",
    env: "x".repeat(36),
    kid: "rtc1:" + "k".repeat(43),
    iat: Date.now(),
    nonce: "n".repeat(22),
    reply: "f10-reply-" + "r".repeat(22),
    query: "a=b",
    keys: { sig: "s".repeat(88), kem: "k".repeat(88) },
    sdp,
  } as any);
  const t = types(payload.sdp);
  const size = new TextEncoder().encode(JSON.stringify(payload)).length;
  const b = bad(payload.sdp);
  row(
    "B3 client filter on a Firefox/Chrome-style SDP (fitSdp byte budget)",
    "only UDP comp-1 host (incl. mDNS names, by design)/srflx/relay at reachable addresses; trimmed; fits the budget",
    `kept ${JSON.stringify(t)}; disallowed=${b.length}; payload ${size} of ${MAX_PAYLOAD_BYTES} B`,
    b.length === 0 && size <= MAX_PAYLOAD_BYTES && (t["udp/srflx"] ?? 0) >= 1,
  );
  const recv = filterCandidates(sdp, { count: RTC_MAX_REMOTE_CANDIDATES });
  const n = recv.split(/\r?\n/).filter((l) => l.startsWith("a=candidate:")).length;
  // The cap is asserted against the decided value (at most 12), not the imported
  // constant: a check against the product's own constant passes whatever the product sets it to.
  const SPEC_REMOTE_CAP = 12;
  row(
    "B3b receive cap (env side filterCandidates count)",
    `≤ ${SPEC_REMOTE_CAP} candidates, none disallowed`,
    `kept ${n}: ${JSON.stringify(types(recv))}; disallowed=${bad(recv).length}; product constant ${RTC_MAX_REMOTE_CANDIDATES}`,
    n <= SPEC_REMOTE_CAP && RTC_MAX_REMOTE_CANDIDATES === SPEC_REMOTE_CAP && bad(recv).length === 0,
  );
}

// ---------------------------------------------------------------- E1
const decodes = (u: string) =>
  Option.isSome(Schema.decodeUnknownOption(RtcGatewaySettingsPatch as any)({ stunUrl: u }));
const hostile = [
  "stun:stun.example\r\nX-Evil: 1",
  "stun:stun.example:3478?transport=tcp",
  "stuns:stun.example:5349",
  "turn:stun.example:3478",
  "turns:stun.example",
  "stun:user:pass@stun.example",
  "stun:user@stun.example",
  "stun:[fe80::1%25eth0]:3478",
  "stun:[fe80::1%eth0]",
  "stun:stün.example",
  "stun:" + "a".repeat(64) + ".example",
  "stun:stun.example\u0000",
  "stun:stun.example:0",
  "stun:stun.example:65536",
  "stun:stun.example:",
  "stun://stun.example",
  "STUN:stun.example",
  "stun:",
  "stun:stun.example#x",
  "stun:0x7f000001",
  "stun:2130706433",
  "stun:10.1",
  "stun:010.0.0.1",
  "stun:stun.example:3478/path",
  "http://stun.example",
  "stun:127.0.0.1",
  "stun:127.0.0.1:3478",
  "stun:0.0.0.0",
  "stun:localhost",
  "stun:a.localhost",
  "stun:[::1]:3478",
  "stun:[::]",
  "stun:[::ffff:127.0.0.1]",
];
const controls = [
  "stun:stun.example",
  "stun:stun.example:3478",
  "stun:198.51.100.7:3478",
  "stun:[2001:db8::1]:3478",
  "stun:xn--stn-hoa.example",
  " stun:stun.example ",
];
{
  const accepted = hostile.filter(decodes);
  const okControls = controls.filter(decodes);
  row(
    "E1 RtcGatewaySettingsPatch with hostile STUN URLs",
    "only stun:host[:port] at a public-capable host decodes",
    `${hostile.length} hostile: accepted=${JSON.stringify(accepted)}; controls accepted ${okControls.length}/${controls.length} (${
      controls
        .filter((c) => !decodes(c))
        .map((c) => JSON.stringify(c))
        .join(",") || "all"
    })`,
    accepted.length === 0 && okControls.length >= controls.length - 1,
  );
  const local = hostile.filter((u) => rtcStunUrlProblem(u) === "local");
  lines.push(
    `# E1 note: local-only refused (${local.length}): ${local.join(", ")}; isRtcStunUrl(" stun:stun.example ")=${isRtcStunUrl(" stun:stun.example ")} (the patch trims)`,
  );
  console.log(lines.at(-1));
}
void NTFY_MAX_BODY_BYTES;
