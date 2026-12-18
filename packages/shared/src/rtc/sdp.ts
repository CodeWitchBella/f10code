// SDP helpers for signaling. The SDP travels sealed, so filtering candidates is about size (ntfy
// refuses bodies above 4,079 bytes), not secrecy.

/** Candidates kept per type; any other type (or TCP) is dropped. */
export type RtcCandidateCaps = Readonly<Record<"host" | "srflx" | "relay", number>>;

/**
 * Sized for ntfy's body limit: a host or srflx line is about 100–200 bytes. Relay is reserved for
 * TURN, so neither side's public address can be crowded out by hosts.
 */
const RTC_CANDIDATE_CAPS: RtcCandidateCaps = { host: 4, srflx: 2, relay: 2 };
/** For an incoming offer, already capped by its sender: only the reachability rules apply. */
export const RTC_CANDIDATES_UNCAPPED: RtcCandidateCaps = {
  host: Number.POSITIVE_INFINITY,
  srflx: Number.POSITIVE_INFINITY,
  relay: Number.POSITIVE_INFINITY,
};

const parseIpv4 = (address: string): ReadonlyArray<number> | undefined => {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => octet <= 255) ? octets : undefined;
};

/** Loopback, link-local and unspecified addresses can never reach the other device. */
const isUnreachableAddress = (address: string): boolean => {
  const ipv4 = parseIpv4(address);
  if (ipv4 !== undefined) {
    const [a, b] = ipv4;
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  const ipv6 = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (!ipv6.includes(":")) return false; // a hostname, e.g. a browser's mDNS `.local` name
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ipv6);
  if (mapped) return isUnreachableAddress(mapped[1]!);
  return ipv6 === "::1" || ipv6 === "::" || /^fe[89ab][0-9a-f]:/.test(ipv6);
};

/**
 * Drops TCP, unreachable (loopback, link-local) and non-component-1 candidates, then keeps the
 * highest-priority `caps[type]` of each type, in SDP order. By type, not position: Pion's SDP
 * order is not priority order, and browsers list srflx and relay last.
 */
export const filterCandidates = (sdp: string, caps = RTC_CANDIDATE_CAPS): string => {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const byType = new Map<string, Array<{ readonly index: number; readonly priority: number }>>();
  lines.forEach((line, index) => {
    if (!line.startsWith("a=candidate:")) return;
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
    const [, component, transport, priority, address, , typ, type] = line.split(" ");
    if (
      component !== "1" ||
      transport?.toLowerCase() !== "udp" ||
      address === undefined ||
      isUnreachableAddress(address) ||
      typ !== "typ" ||
      (type !== "host" && type !== "srflx" && type !== "relay")
    ) {
      return;
    }
    const list = byType.get(type) ?? [];
    list.push({ index, priority: Number(priority) || 0 });
    byType.set(type, list);
  });
  const kept = new Set<number>();
  for (const [type, list] of byType) {
    const cap = caps[type as keyof RtcCandidateCaps];
    // Stable, so equal priorities keep SDP order.
    for (const { index } of [...list].sort((a, b) => b.priority - a.priority).slice(0, cap)) {
      kept.add(index);
    }
  }
  return lines
    .filter((line, index) => !line.startsWith("a=candidate:") || kept.has(index))
    .join(newline);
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
