// SDP helpers for signaling. The SDP travels sealed, so filtering candidates is about size (ntfy
// refuses bodies above 4,079 bytes), not secrecy.

/** A Pion host candidate line, with ufrag, generation and CRLF, is about 100–132 bytes. */
const RTC_MAX_CANDIDATES = 8;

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
 * Drops loopback and link-local candidates, and those for a component other than 1 (RTCP, which a
 * bundled data channel never uses; Pion lists every candidate for both), then keeps at most `max`
 * of the rest in SDP order (which is priority order). LAN, Tailscale (100.64/10,
 * fd7a:115c:a1e0::/48), other private IPv6, public addresses and mDNS names stay.
 */
export const filterCandidates = (sdp: string, max = RTC_MAX_CANDIDATES): string => {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  let kept = 0;
  return sdp
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.startsWith("a=candidate:")) return true;
      // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
      const [, component, , , address] = line.split(" ");
      if (component !== "1" || address === undefined || isUnreachableAddress(address)) return false;
      if (kept >= max) return false;
      kept += 1;
      return true;
    })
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
