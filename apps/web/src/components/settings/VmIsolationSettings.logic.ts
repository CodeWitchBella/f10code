import {
  type EnvironmentId,
  type ServerConfig,
  isVmInternalHostName,
  type McpServerConfig,
  normalizeVmHostName,
  type VmAvailability,
  VM_NETWORK_ALLOWLIST_MAX_ENTRIES,
  VmNetworkAllowlist,
  type VmNetworkCredential,
  vmNetworkCredentialProblem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const isAllowlist = Schema.is(VmNetworkAllowlist);

/** A server that knows VM threads. One that can't run them still says why and what to do. */
export function offersVmIsolation(availability: VmAvailability | undefined): boolean {
  return availability !== undefined;
}

/**
 * Every server here that could run VM threads runs in the Flatpak sandbox, which runs every launch
 * in an isolated VM (00-decisions F6, F7), so the isolation switch has nothing to choose. One rule for
 * the settings page and for search.
 */
export function vmSettingsForcedBySandbox(
  environments: ReadonlyArray<{
    readonly serverConfig?: Pick<ServerConfig, "sandboxMode" | "vmAvailability"> | null;
  }>,
): boolean {
  const vm = environments.filter((environment) => {
    const availability = environment.serverConfig?.vmAvailability;
    return offersVmIsolation(availability) && availability?.reason !== "unsupported-platform";
  });
  return vm.length > 0 && vm.every((environment) => environment.serverConfig?.sandboxMode === true);
}

/**
 * The entry a draft adds to a project's VM network allowlist, or why it can't. Matching is
 * case-insensitive and `*.example.com` covers only the names below `example.com`, as in the proxy.
 */
export function validateVmAllowlistEntry(
  draft: string,
  entries: ReadonlyArray<string>,
  resolve: MessageResolver = mSource,
): { readonly entry: string | null; readonly error: string | null } {
  const entry = normalizeVmHostName(draft);
  if (entry.length === 0) return { entry: null, error: null };
  const refuse = (error: string) => ({ entry: null, error });
  if (/^[^:]+:\d+$/u.test(entry)) {
    return refuse(
      resolve(msg("Leave out the port. VM threads reach allowed hosts on port 443 only.")),
    );
  }
  if (/^\[?[\d.a-f]*:[\d.:a-f]*\]?$/u.test(entry) || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(entry)) {
    return refuse(resolve(msg("Use a host name. VM threads can't reach IP addresses.")));
  }
  if (isVmInternalHostName(entry)) {
    return refuse(resolve(msg("T3 Code's own VM hosts can't be added.")));
  }
  if (!isAllowlist([entry])) {
    return refuse(
      resolve(
        msg(
          "Enter a host name such as registry.npmjs.org, or *.example.com for every name below example.com.",
        ),
      ),
    );
  }
  if (entries.includes(entry)) return refuse(resolve(msg("Already on the allowlist.")));
  const name = entry.replace(/^\*\./u, "");
  const wildcard = entries.find(
    (candidate) => candidate.startsWith("*.") && name.endsWith(candidate.slice(1)),
  );
  if (wildcard !== undefined) {
    return refuse(resolve(msg`Already allowed by ${{ wildcard }}.`));
  }
  if (entries.length >= VM_NETWORK_ALLOWLIST_MAX_ENTRIES) {
    return refuse(resolve(msg("The allowlist holds up to 200 hosts.")));
  }
  return { entry, error: null };
}

/**
 * Why this connection can only look at VM settings. They pick the binary the server runs and what
 * a sandbox may reach, so the server requires `providers:manage` on every environment it changes.
 */
export function vmSettingsReadOnlyReason(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  manageableIds: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver = mSource,
): string | null {
  if (environments.length === 0) {
    return resolve(msg("Connect an environment to change VM settings."));
  }
  const readOnly = environments.filter(
    (environment) => !manageableIds.has(environment.environmentId),
  );
  if (readOnly.length === 0) return null;
  return resolve(
    msg`This connection lacks permission to change VM settings on ${{
      environments: readOnly.map((environment) => environment.label).join(", "),
    }}.`,
  );
}

/** How the settings offer a credential; a PyPI token is a password for the user name `__token__`. */
export type VmCredentialKind = "pypi" | "bearer" | "basic" | "header";

const PYPI_USER = "__token__";

export const VM_CREDENTIAL_KIND_LABELS = {
  pypi: msg("PyPI token"),
  bearer: msg("Bearer token"),
  basic: msg("User name and password"),
  header: msg("Custom header"),
} as const satisfies Record<VmCredentialKind, unknown>;

export function vmCredentialKind(
  credential: Pick<VmNetworkCredential, "scheme" | "name">,
): VmCredentialKind {
  return credential.scheme === "basic" && credential.name === PYPI_USER
    ? "pypi"
    : credential.scheme;
}

/** Whether the allowlist lets VM threads reach `host`, so its credential is ever sent. */
export function vmCredentialHostAllowed(host: string, allowlist: ReadonlyArray<string>): boolean {
  const bare = host.replace(/^\*\./u, "");
  return allowlist.some((entry) =>
    entry === host ? true : entry.startsWith("*.") && bare.endsWith(entry.slice(1)),
  );
}

/** The credential a draft saves for its host, or why it can't. */
export function validateVmCredentialDraft(
  draft: {
    readonly kind: VmCredentialKind;
    readonly host: string;
    readonly name: string;
    readonly value: string;
  },
  resolve: MessageResolver = mSource,
):
  | { readonly host: string; readonly credential: VmNetworkCredential; readonly error: null }
  | { readonly host: null; readonly credential: null; readonly error: string | null } {
  const refuse = (error: string | null) => ({ host: null, credential: null, error });
  const host = validateVmAllowlistEntry(draft.host, [], resolve);
  if (host.entry === null) return refuse(host.error);
  const name = draft.name.trim();
  const credential: VmNetworkCredential =
    draft.kind === "pypi"
      ? { scheme: "basic", name: PYPI_USER, value: draft.value }
      : draft.kind === "bearer"
        ? { scheme: "bearer", value: draft.value }
        : { scheme: draft.kind, name, value: draft.value };
  if (draft.kind === "header" && name === "") return refuse(null);
  switch (vmNetworkCredentialProblem(credential)) {
    case null:
      break;
    case "control-character":
      return refuse(resolve(msg("Remove line breaks and other control characters.")));
    case "colon-in-user":
      return refuse(resolve(msg("A user name can't contain a colon.")));
    case "invalid-header-name":
    case "reserved-header-name":
    case "unexpected-name":
      return refuse(
        resolve(msg("Enter a header name other than Host, Content-Length or a connection header.")),
      );
  }
  if (draft.value === "") return refuse(null);
  return { host: host.entry, credential, error: null };
}

/** The environment's MCP servers VM threads could use, by name: only those that run a command. */
export function vmMcpServerChoices(
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<{ readonly name: string; readonly config: McpServerConfig }> {
  return Object.entries(configs)
    .filter(([, config]) => config.transport.type === "stdio")
    .map(([name, config]) => ({ name, config }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** The server's saved entry with VM threads switched; redacted secrets are kept by the save. */
export function withVmThreads(config: McpServerConfig, on: boolean): McpServerConfig {
  const { vmThreads: _previous, ...rest } = config;
  return on ? { ...rest, vmThreads: true } : rest;
}
