/**
 * The network of a VM thread's `html_render` page: the thread's allowlist over HTTPS on port 443,
 * as the two headers that hold a page to it (docs/internals/05_remote.md). The server writes them;
 * the desktop shell and the phone bridge read the hosts back and write their own.
 */

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const NAME = `(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?`;
const ENTRY = new RegExp(`^(\\*\\.)?(${NAME})$`);
/** One host as `connectionAllowlist` writes it. */
const PATTERN = new RegExp(`^"https://(\\{:sub\\.\\}\\+)?(${NAME})/\\*"$`);
/**
 * Names for this device, the local network or a VM's own routes. The VM proxy refuses the
 * addresses they stand for, which a header can't, and a wildcard can't leave such names out.
 */
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|arpa)$/;
/** A page over the "http" channel has 64 KiB for its whole head. */
const MAX_HEADER_LENGTH = 32 * 1024;

const RESPONSE_ORIGIN = "response-origin";

/** The entries that both headers can hold a page to, as the VM proxy compares them. */
function pageHosts(allowlist: ReadonlyArray<string>): ReadonlyArray<string> {
  const hosts = new Set<string>();
  for (const entry of allowlist) {
    const host = entry.trim().toLowerCase().replace(/\.$/, "");
    const name = ENTRY.exec(host)?.[2];
    if (name === undefined || LOCAL_NAME.test(name)) continue;
    // A name the URL parser refuses or rewrites would stand for another host.
    if (URL.parse(`https://${name}/`)?.hostname === name) hosts.add(host);
  }
  return [...hosts];
}

/**
 * The headers for `hosts`, or null when there are none or too many, so that the page stays offline.
 * `Connection-Allowlist` blocks redirects by default, which must stay: it checks only the first
 * address, so an allowed host could send the page on to any other.
 */
export function pageNetworkHeaders(allowlist: ReadonlyArray<string>): {
  readonly contentPolicy: string;
  readonly connectionAllowlist: string;
} | null {
  const hosts = pageHosts(allowlist);
  if (hosts.length === 0) return null;
  const inline = "blob: data:";
  const contentPolicy = [
    // By the policy's specification `https:` doesn't cover WebSockets.
    `default-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${inline} ${hosts.map((host) => `https://${host} wss://${host}`).join(" ")}`,
    `worker-src ${inline}`,
    // Never a host: its document would bring its own network, without the page's limits.
    `frame-src ${inline}`,
    "object-src 'none'",
    "form-action 'none'",
  ].join("; ");
  // `*` would also match an empty name before the dot, which the VM proxy refuses.
  const patterns = hosts.map((host) => `"https://${host.replace(/^\*\./, "{:sub.}+")}/*"`);
  const connectionAllowlist = `(${[RESPONSE_ORIGIN, ...patterns].join(" ")})`;
  return contentPolicy.length + connectionAllowlist.length > MAX_HEADER_LENGTH
    ? null
    : { contentPolicy, connectionAllowlist };
}

/** The hosts in a `connectionAllowlist` from above; none if it holds anything else. */
export function readPageHosts(
  connectionAllowlist: string | null | undefined,
): ReadonlyArray<string> {
  const items = /^\((.*)\)$/.exec(connectionAllowlist ?? "")?.[1]?.split(" ") ?? [];
  if (items.shift() !== RESPONSE_ORIGIN) return [];
  const hosts = items.map((item) => {
    const [, wildcard, name] = PATTERN.exec(item) ?? [];
    return name === undefined ? undefined : `${wildcard === undefined ? "" : "*."}${name}`;
  });
  return hosts.every((host) => host !== undefined) ? pageHosts(hosts) : [];
}
