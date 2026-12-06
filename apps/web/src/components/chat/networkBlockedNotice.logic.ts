import { isVmInternalHostName, normalizeVmHostName } from "@t3tools/contracts";

/** The host a blocked-request notice can add to the project's VM network allowlist, if any. */
export function allowlistCandidateHost(hostname: string): string | null {
  const host = normalizeVmHostName(hostname);
  // `*.t3.internal` denials are refused paths on T3's own guest routes, not hosts to allow.
  if (host.length === 0 || isVmInternalHostName(host)) return null;
  return host;
}
