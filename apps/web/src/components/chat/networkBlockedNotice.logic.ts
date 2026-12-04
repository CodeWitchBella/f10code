/** The host a blocked-request notice can add to the project's VM network allowlist, if any. */
export function allowlistCandidateHost(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, "");
  // `*.t3.internal` denials are refused paths on T3's own guest routes, not hosts to allow.
  if (host.length === 0 || host === "t3.internal" || host.endsWith(".t3.internal")) return null;
  return host;
}
