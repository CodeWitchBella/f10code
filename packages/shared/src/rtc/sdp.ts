// SDP helpers for signaling. The SDP travels sealed, so filtering candidates is about size (ntfy
// refuses bodies above 4,079 bytes) and about which addresses a peer sends checks to, not secrecy.
import { MAX_PAYLOAD_BYTES } from "./protocol.ts";

/**
 * Candidates kept from an offer the environment received. The sender already fit it to the byte
 * budget; this bounds how many addresses one paired device can make the peer send checks to.
 */
export const RTC_MAX_REMOTE_CANDIDATES = 12;

/** `bytes`: the SDP's size as a JSON string (no quotes); `count`: candidates kept. */
export type RtcCandidateLimit = { readonly bytes: number } | { readonly count: number };

const parseIpv4 = (address: string): ReadonlyArray<number> | undefined => {
  const parts = address.split(".");
  // No leading zeros: some parsers read `010` as octal.
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part))) {
    return undefined;
  }
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255) ? octets : undefined;
};

/** Eight 16-bit groups, also from `::` and a trailing dotted IPv4; no zone id. */
const parseIpv6 = (address: string): ReadonlyArray<number> | undefined => {
  let text = address.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const ipv4 = parseIpv4(dotted[2]!);
    if (ipv4 === undefined) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = ipv4;
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groups = (half: string | undefined) => (half ? half.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill("0"), ...tail];
  return all.every((group) => /^[0-9a-f]{1,4}$/.test(group))
    ? all.map((group) => Number.parseInt(group, 16))
    : undefined;
};

/** A name whose last label is a number is an IPv4 form to URL parsers (`0x7f000001`, `10.1`). */
const isHostName = (address: string) =>
  address.length <= 253 &&
  address
    .split(".")
    .every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) &&
  !/^(0x[0-9a-f]*|\d+)$/i.test(address.slice(address.lastIndexOf(".") + 1));

type Address =
  | { readonly family: "ipv4"; readonly octets: ReadonlyArray<number> }
  | { readonly family: "ipv6"; readonly groups: ReadonlyArray<number> }
  | { readonly family: "name" };

const parseAddress = (address: string): Address | undefined => {
  const octets = parseIpv4(address);
  if (octets !== undefined) return { family: "ipv4", octets };
  if (address.includes(":")) {
    const groups = parseIpv6(address);
    if (groups === undefined) return undefined;
    // ::ffff:a.b.c.d in any spelling is the IPv4 address.
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const [high = 0, low = 0] = groups.slice(6);
      return { family: "ipv4", octets: [high >> 8, high & 0xff, low >> 8, low & 0xff] };
    }
    return { family: "ipv6", groups };
  }
  // A browser's mDNS `.local` name.
  return isHostName(address) ? { family: "name" } : undefined;
};

/** Loopback, link-local, unspecified, multicast and limited broadcast never reach the other device. */
const isUnreachable = (address: Address): boolean => {
  if (address.family === "ipv4") {
    const [a = 0, b = 0] = address.octets;
    return (
      a === 0 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a >= 224 && a <= 239) ||
      address.octets.every((octet) => octet === 255)
    );
  }
  if (address.family === "name") return false;
  const [first = 0] = address.groups;
  const zeroUntilLast = address.groups.slice(0, 7).every((group) => group === 0);
  return (
    (zeroUntilLast && (address.groups[7] ?? 0) <= 1) ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00
  );
};

const isLoopback = (address: Address): boolean =>
  address.family === "ipv4"
    ? address.octets[0] === 127
    : address.family === "ipv6" &&
      address.groups.slice(0, 7).every((group) => group === 0) &&
      address.groups[7] === 1;

/** `allowLoopback`: keep loopback candidates, first. Only for a session signaled within this machine. */
export interface RtcCandidateOptions {
  readonly allowLoopback?: boolean | undefined;
}

/**
 * Host candidates in order of use: 0 LAN, CGNAT/Tailscale, public IPv4 and mDNS names; 1 other
 * IPv6 (global, ULA); 2 likely virtual bridges.
 */
const hostTier = (address: Address): 0 | 1 | 2 => {
  if (address.family === "name") return 0;
  if (address.family === "ipv4") {
    const [a, b, c] = address.octets;
    // Default bridges of Docker (172.17/16), libvirt (192.168.122/24) and Podman (10.88/16):
    // rarely the way to another device, but kept if the budget allows.
    if (
      (a === 172 && b === 17) ||
      (a === 192 && b === 168 && c === 122) ||
      (a === 10 && b === 88)
    ) {
      return 2;
    }
    return 0;
  }
  const [g0, g1, g2] = address.groups;
  return g0 === 0xfd7a && g1 === 0x115c && g2 === 0xa1e0 ? 0 : 1;
};

interface Candidate {
  readonly index: number;
  readonly line: string;
  readonly type: "host" | "srflx" | "relay";
  readonly priority: number;
  readonly address: Address;
  readonly key: string;
}

const parseCandidate = (
  raw: string,
  index: number,
  allowLoopback: boolean,
): Candidate | undefined => {
  // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type>
  //   [raddr <address> rport <port>] [extensions…]
  const [foundation, component, transport, priority, host, port, typ, type, ...rest] = raw
    .slice("a=candidate:".length)
    .split(" ");
  if (
    foundation === undefined ||
    component !== "1" ||
    transport?.toLowerCase() !== "udp" ||
    priority === undefined ||
    host === undefined ||
    port === undefined ||
    typ !== "typ" ||
    (type !== "host" && type !== "srflx" && type !== "relay")
  ) {
    return undefined;
  }
  const address = parseAddress(host);
  if (address === undefined) return undefined;
  if (isUnreachable(address) && !(allowLoopback && isLoopback(address))) return undefined;
  // Peers need no `generation`, `ufrag` (the SDP's ice-ufrag applies), `network-id` or
  // `network-cost`; Pion, Chrome and Firefox parse every extension as optional.
  const related =
    rest[0] === "raddr" && rest[2] === "rport" ? ` ${rest.slice(0, 4).join(" ")}` : "";
  return {
    index,
    line: `a=candidate:${foundation} 1 ${transport} ${priority} ${host} ${port} typ ${type}${related}`,
    type,
    priority: Number(priority) || 0,
    address,
    key: `${host.toLowerCase()} ${port}`,
  };
};

const byPriority = (a: Candidate, b: Candidate) => b.priority - a.priority;

/** Takes one from each list in turn, so no one address family crowds out the others. */
const interleave = <A>(lists: ReadonlyArray<ReadonlyArray<A>>): Array<A> => {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: longest }, (_, round) =>
    lists.flatMap((list) => list.slice(round, round + 1)),
  ).flat();
};

/** srflx, relay, then hosts by tier (each across families), extra IPv6 addresses of a /64 last. */
const ranked = (candidates: ReadonlyArray<Candidate>): Array<Candidate> => {
  const sorted = [...candidates].sort(byPriority);
  const hosts = sorted.filter((candidate) => candidate.type === "host");
  const prefixes = new Set<string>();
  const loopback = hosts.filter((host) => isLoopback(host.address));
  const tiers: [Array<Candidate>, Array<Candidate>, Array<Candidate>, Array<Candidate>] = [
    [],
    [],
    [],
    [],
  ];
  for (const host of hosts) {
    if (isLoopback(host.address)) continue;
    const prefix =
      host.address.family === "ipv6" ? host.address.groups.slice(0, 4).join(":") : undefined;
    const extra = prefix !== undefined && prefixes.has(prefix);
    if (prefix !== undefined) prefixes.add(prefix);
    tiers[extra ? 3 : hostTier(host.address)].push(host);
  }
  return [
    ...loopback,
    ...sorted.filter((candidate) => candidate.type === "srflx"),
    ...sorted.filter((candidate) => candidate.type === "relay"),
    ...tiers.flatMap((tier) =>
      interleave(
        (["ipv4", "ipv6", "name"] as const).map((family) =>
          tier.filter((host) => host.address.family === family),
        ),
      ),
    ),
  ];
};

const utf8 = new TextEncoder();
/** What `text` adds to the payload as part of a JSON string: escapes count (`\r\n` is 4 bytes). */
const jsonBytes = (text: string) => utf8.encode(JSON.stringify(text)).length - 2;

/**
 * Keeps UDP, component-1 host, srflx and relay candidates at reachable addresses, trimmed of
 * attributes peers don't need, as many as `limit` allows in the order `ranked` gives. Lines keep
 * their SDP positions.
 */
export const filterCandidates = (
  sdp: string,
  limit: RtcCandidateLimit,
  options?: RtcCandidateOptions,
): string => {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const seen = new Set<string>();
  const candidates: Array<Candidate> = [];
  lines.forEach((line, index) => {
    if (!line.startsWith("a=candidate:")) return;
    const candidate = parseCandidate(line, index, options?.allowLoopback === true);
    // Another line with the same address and port adds nothing.
    if (candidate === undefined || seen.has(candidate.key)) return;
    seen.add(candidate.key);
    candidates.push(candidate);
  });
  const kept = new Map<number, string>();
  if ("count" in limit) {
    for (const candidate of ranked(candidates).slice(0, limit.count)) {
      kept.set(candidate.index, candidate.line);
    }
  } else {
    const rest = lines.filter((line) => !line.startsWith("a=candidate:")).join(newline);
    let left = limit.bytes - jsonBytes(rest);
    for (const candidate of ranked(candidates)) {
      const cost = jsonBytes(`${candidate.line}${newline}`);
      if (cost > left) continue;
      left -= cost;
      kept.set(candidate.index, candidate.line);
    }
  }
  return lines
    .flatMap((line, index) => {
      if (!line.startsWith("a=candidate:")) return [line];
      const trimmed = kept.get(index);
      return trimmed === undefined ? [] : [trimmed];
    })
    .join(newline);
};

/**
 * The payload with as many of its SDP's candidates as fit one ntfy body next to everything
 * else in it. Measured as JSON.stringify writes it, which is what sealing encodes.
 */
export const fitSdp = <P extends { readonly sdp: string }>(
  payload: P,
  options?: RtcCandidateOptions,
): P => {
  const others = utf8.encode(JSON.stringify({ ...payload, sdp: "" })).length;
  return {
    ...payload,
    sdp: filterCandidates(payload.sdp, { bytes: MAX_PAYLOAD_BYTES - others }, options),
  };
};

/**
 * Every `a=fingerprint` in the SDP as `alg VALUE`, sorted and deduplicated.
 * @public
 */
export const sdpFingerprints = (sdp: string): ReadonlyArray<string> => {
  const found = new Set<string>();
  for (const line of sdp.split(/\r?\n/)) {
    const match = /^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)\s*$/.exec(line);
    if (match) found.add(`${match[1]!.toLowerCase()} ${match[2]!.toUpperCase()}`);
  }
  return [...found].sort();
};
