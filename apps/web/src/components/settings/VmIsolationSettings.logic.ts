import { type EnvironmentId, type VmAvailability, VmNetworkAllowlist } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

const VM_NETWORK_ALLOWLIST_MAX_ENTRIES = 200;
const isAllowlist = Schema.is(VmNetworkAllowlist);

/** A server that could ever run VM threads; one that never can shows no VM settings. */
export function offersVmIsolation(availability: VmAvailability | undefined): boolean {
  return availability !== undefined && availability.reason !== "unsupported-platform";
}

/**
 * The entry a draft adds to a project's VM network allowlist, or why it can't. Matching is
 * case-insensitive and `*.example.com` covers only the names below `example.com`, as in the proxy.
 */
export function validateVmAllowlistEntry(
  draft: string,
  entries: ReadonlyArray<string>,
  resolve: MessageResolver = m,
): { readonly entry: string | null; readonly error: string | null } {
  const entry = draft.trim().toLowerCase().replace(/\.$/u, "");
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
  if (entry === "t3.internal" || entry.endsWith(".t3.internal")) {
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
  resolve: MessageResolver = m,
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
