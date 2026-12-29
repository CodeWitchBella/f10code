/**
 * The network of a VM thread's `html_render` page: the thread's allowlist over HTTPS on port 443,
 * as the two headers that hold a page to it (docs/internals/05_remote.md). The server writes them;
 * the desktop shell and the phone bridge read the hosts back and write their own.
 */

import {
  isVmHostAllowlisted,
  normalizeVmHostName,
  vmHostMatches,
  type VmPageBlockedHost,
  type VmReachableHosts,
} from "@t3tools/contracts";

import type { McpAppCsp } from "./mcpApp.ts";
import { parseUrl } from "./url.ts";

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

/** Its host ends the way every address parser ends it: no user, escape, space or backslash. */
const NAMED_HTTPS_URL = /^https:\/\/((?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*\.?)(?::443)?(?:[/?#]|$)/i;

/** Whether some name matches both entries. */
const overlap = (left: string, right: string) =>
  vmHostMatches(left, normalizeVmHostName(right)) ||
  vmHostMatches(right, normalizeVmHostName(left));

/**
 * The entries a VM's own pages may reach: its previews, visuals and MCP apps. Nothing can hold a
 * page's script to downloads, so each download-only host stays out, and with it every wildcard
 * that covers it: the headers below can't leave a name out of one.
 */
export const vmPageHosts = ({
  allowlist,
  downloadHosts,
}: VmReachableHosts): ReadonlyArray<string> =>
  allowlist.filter((entry) => !downloadHosts.some(({ host }) => overlap(entry, host)));

/**
 * Of the hosts pages asked for, those they are refused only because of download-only entries. The
 * others are allowed, or the VM can't reach them either.
 */
export function vmPageBlockedHosts(
  hosts: VmReachableHosts,
  asked: Iterable<string>,
): ReadonlyArray<VmPageBlockedHost> {
  const pageHosts = vmPageHosts(hosts);
  const downloadOnly = hosts.downloadHosts.map(({ host }) => host);
  const entries = [...hosts.allowlist, ...downloadOnly];
  return [...new Set([...asked].map(normalizeVmHostName))].flatMap((hostname) => {
    if (LOCAL_NAME.test(hostname) || isVmHostAllowlisted(pageHosts, hostname)) return [];
    const matching = entries.filter((entry) => vmHostMatches(entry, hostname));
    if (matching.length === 0) return [];
    // One entry has to let it through: the narrowest, which the fewest others hold back.
    const narrowest = matching.reduce((best, entry) => (vmHostMatches(best, entry) ? entry : best));
    return [
      {
        hostname,
        downloadOnly: downloadOnly.filter(
          (entry) => vmHostMatches(entry, hostname) || overlap(entry, narrowest),
        ),
      },
    ];
  });
}

/**
 * Whether a VM thread's `allowlist` lets a client load `url` with nobody asking for it, as it lets
 * the VM connect. An allowlist that isn't known allows nothing. Give it the address as the loader
 * gets it, since address parsers differ.
 */
export function vmAllowsLoad(allowlist: ReadonlyArray<string> | undefined, url: string): boolean {
  if (/^(?:data|blob):/i.test(url)) return true;
  const host = normalizeVmHostName(NAMED_HTTPS_URL.exec(url)?.[1] ?? "");
  return (
    allowlist !== undefined &&
    host !== "" &&
    !LOCAL_NAME.test(host) &&
    isVmHostAllowlisted(allowlist, host)
  );
}

/** The host of a domain that a VM's MCP app can have at all, or "". */
const domainHost = (domain: string) =>
  /^(?:https|wss):\/\/([^:]+)(?::443)?$/i.exec(domain)?.[1]?.toLowerCase() ?? "";

/** The hosts an MCP app declared that `vmMcpAppCsp` looks at. */
export const mcpAppHosts = (csp: McpAppCsp | undefined): ReadonlyArray<string> =>
  [csp?.connectDomains, csp?.resourceDomains, csp?.baseUriDomains].flatMap((domains) =>
    (domains ?? []).map(domainHost).filter((host) => host !== ""),
  );

/**
 * What of an MCP app's declared domains a VM thread's allowlist lets it have. Never a frame: its
 * document would bring its own network, without the app's limits.
 */
export function vmMcpAppCsp(
  csp: McpAppCsp | undefined,
  /** `vmPageHosts` of the thread's access. */
  allowlist: ReadonlyArray<string>,
): McpAppCsp {
  const allowed = (domains: ReadonlyArray<string> | undefined) =>
    domains?.filter((domain) => {
      const host = domainHost(domain);
      // An entry matches a `*.` domain as it does any name: when it covers all below it.
      return host !== "" && !LOCAL_NAME.test(host) && isVmHostAllowlisted(allowlist, host);
    }) ?? [];
  return {
    connectDomains: allowed(csp?.connectDomains),
    resourceDomains: allowed(csp?.resourceDomains),
    baseUriDomains: allowed(csp?.baseUriDomains),
  };
}

const RESPONSE_ORIGIN = "response-origin";

/** The entries that both headers can hold a page to, as the VM proxy compares them. */
function pageHosts(allowlist: ReadonlyArray<string>): ReadonlyArray<string> {
  const hosts = new Set<string>();
  for (const entry of allowlist) {
    const host = entry.trim().toLowerCase().replace(/\.$/, "");
    const name = ENTRY.exec(host)?.[2];
    if (name === undefined || LOCAL_NAME.test(name)) continue;
    // A name the URL parser refuses or rewrites would stand for another host.
    if (parseUrl(`https://${name}/`)?.hostname === name) hosts.add(host);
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
