import {
  normalizeVmHostName,
  type ProjectId,
  type ServerSettings,
  type ThreadToolOverrides,
  type VmAccessChange,
  VmAccessOverrides,
  type VmAccessSource,
  type VmAccessView,
  type VmForgeAccess,
  type VmNetworkCredential,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { applyThreadToolOverrides } from "./agentTools.ts";
import { resolveProjectSettings } from "./projectSettings.ts";

export const isStorableVmAccess = Schema.is(Schema.UndefinedOr(VmAccessOverrides));

/** What a thread stores of its access; both absent when it follows its project's settings. */
export interface VmAccessOwner {
  readonly vmAccess?: VmAccessOverrides | undefined;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

/** A VM thread's access as it is now, which everything that enforces a part of it reads. */
export interface VmAccess {
  readonly view: VmAccessView;
  /** Stored, but nothing acts on it yet, like `readableProjects`. */
  readonly forge: VmForgeAccess;
  readonly readableProjects: ReadonlySet<ProjectId>;
  /** Every entry the thread may reach; a host it turned off matches none of them. */
  readonly allowlist: ReadonlyArray<string>;
  /** `null`: the thread goes without the settings' credential for this entry. */
  readonly credentials: ReadonlyArray<{
    readonly entry: string;
    readonly credential: VmNetworkCredential | null;
  }>;
  readonly mcpServers: ReadonlySet<string>;
}

/** Whether `wildcard` lets through `entry`, a host or a wildcard itself. */
const covers = (wildcard: string, entry: string) =>
  wildcard.startsWith("*.") && entry !== wildcard && entry.endsWith(wildcard.slice(1));

const ownBoolean = (switches: Readonly<Record<string, boolean>>, name: string) =>
  Object.hasOwn(switches, name) ? switches[name] : undefined;

/**
 * The one place a VM thread's access is worked out: its project's settings, with its own changes
 * over them.
 */
export function resolveVmAccess(
  settings: ServerSettings,
  projectId: ProjectId | null,
  owner: VmAccessOwner,
): VmAccess {
  const { settings: project, sources } = resolveProjectSettings(settings, projectId);
  const projectServers =
    projectId === null ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;
  const overrides = owner.vmAccess ?? {};
  const settingsSource = (key: keyof typeof sources): VmAccessSource =>
    sources[key] === "project" ? "project" : "environment";

  /** The settings' entries, then the thread's own: `true` ones stay after settings drop them. */
  const switches = (
    inherited: ReadonlyArray<string>,
    own: Readonly<Record<string, boolean>>,
    source: VmAccessSource,
  ) => {
    const known = new Set(inherited);
    return [...known, ...Object.keys(own).filter((name) => !known.has(name))].map((name) => {
      const chosen = ownBoolean(own, name);
      return {
        name,
        on: chosen ?? known.has(name),
        inherited: known.has(name),
        source: chosen === undefined ? source : ("thread" as const),
      };
    });
  };

  const hosts = switches(
    project.vmNetworkAllowlist.map(normalizeVmHostName),
    overrides.network ?? {},
    settingsSource("vmNetworkAllowlist"),
  );
  const off = hosts.filter((host) => !host.on).map(({ name }) => name);
  const network = hosts.map(({ name, ...host }) => {
    const blockedBy = host.on ? off.find((entry) => covers(name, entry)) : undefined;
    return {
      entry: name,
      ...host,
      ...(blockedBy === undefined ? {} : { on: false, blockedBy }),
    };
  });
  const allowlist = network.filter(({ on }) => on).map(({ entry }) => entry);
  const reaches = (entry: string) =>
    allowlist.some(
      (allowed) => allowed === entry || covers(allowed, entry) || covers(entry, allowed),
    );

  const credentialsOff = overrides.credentials ?? {};
  const settingsCredentials = Object.entries(project.vmNetworkCredentials).map(
    ([host, credential]) => ({ entry: normalizeVmHostName(host), credential }),
  );
  const credentials = settingsCredentials.map(({ entry, credential }) => {
    const on = !Object.hasOwn(credentialsOff, entry);
    return {
      entry,
      scheme: credential.scheme,
      ...(credential.name === undefined ? {} : { name: credential.name }),
      on,
      inherited: true,
      source: on ? settingsSource("vmNetworkCredentials") : ("thread" as const),
      reachable: reaches(entry),
    };
  });

  const readableProjects = switches(
    project.vmReadableProjects,
    overrides.readableProjects ?? {},
    settingsSource("vmReadableProjects"),
  ).map(({ name, ...row }) => ({ projectId: name as ProjectId, ...row }));

  // Only the environment opts a server in: a project's own server of the same name isn't it.
  const optedIn = (servers: ServerSettings["mcpServers"]) =>
    Object.entries(servers).filter(
      ([, server]) => server.vmThreads === true && server.transport.type === "stdio",
    );
  const effective = applyThreadToolOverrides(project, owner.toolOverrides).mcpServers;
  const mcpServers = optedIn(project.mcpServers).map(([name, server]) => ({
    name,
    on: effective[name]!.enabled,
    inherited: server.enabled,
    source: Object.hasOwn(owner.toolOverrides?.mcpServers ?? {}, name)
      ? ("thread" as const)
      : Object.hasOwn(projectServers ?? {}, name)
        ? ("project" as const)
        : ("environment" as const),
  }));

  const forge = overrides.forge ?? project.vmForgeAccess;
  return {
    view: {
      forge: {
        value: forge,
        inherited: project.vmForgeAccess,
        source: overrides.forge === undefined ? settingsSource("vmForgeAccess") : "thread",
      },
      readableProjects,
      network,
      credentials,
      mcpServers,
    },
    forge,
    readableProjects: new Set(
      readableProjects.filter(({ on }) => on).map((project) => project.projectId),
    ),
    allowlist,
    credentials: settingsCredentials.map(({ entry, credential }) => ({
      entry,
      credential: Object.hasOwn(credentialsOff, entry) ? null : credential,
    })),
    mcpServers: new Set(mcpServers.filter(({ on }) => on).map(({ name }) => name)),
  };
}

function applySwitches<Value>(
  current: Readonly<Record<string, Value>> | undefined,
  change: Readonly<Record<string, Value | null>> | undefined,
): Record<string, Value> | undefined {
  const next = new Map(Object.entries(current ?? {}));
  for (const [name, value] of Object.entries(change ?? {})) {
    if (value === null) next.delete(name);
    else next.set(name, value);
  }
  return next.size === 0 ? undefined : Object.fromEntries(next);
}

/** What a thread stores after `change`; a part with nothing changed is undefined, which clears it. */
export function applyVmAccessChange(
  owner: VmAccessOwner,
  change: VmAccessChange,
): Required<VmAccessOwner> {
  const current = change.reset === true ? {} : (owner.vmAccess ?? {});
  const forge = change.forge === undefined ? current.forge : (change.forge ?? undefined);
  const readableProjects = applySwitches(current.readableProjects, change.readableProjects);
  const network = applySwitches(current.network, change.network);
  const credentials = applySwitches<false>(current.credentials, change.credentials);
  const vmAccess: VmAccessOverrides = {
    ...(forge === undefined ? {} : { forge }),
    ...(readableProjects === undefined ? {} : { readableProjects }),
    ...(network === undefined ? {} : { network }),
    ...(credentials === undefined ? {} : { credentials }),
  };
  const mcpServers = applySwitches(
    change.reset === true ? undefined : owner.toolOverrides?.mcpServers,
    change.mcpServers,
  );
  const { mcpServers: _mcpServers, ...tools } = owner.toolOverrides ?? {};
  const toolOverrides = { ...tools, ...(mcpServers === undefined ? {} : { mcpServers }) };
  return {
    vmAccess: Object.keys(vmAccess).length === 0 ? undefined : vmAccess,
    toolOverrides: Object.keys(toolOverrides).length === 0 ? undefined : toolOverrides,
  };
}

/**
 * `change` with what the settings already give turned into "follow the settings", so a thread
 * stores only what differs.
 */
export function withoutInheritedValues(
  settings: ServerSettings,
  projectId: ProjectId | null,
  owner: VmAccessOwner,
  change: VmAccessChange,
): VmAccessChange {
  const { view } = resolveVmAccess(settings, projectId, {});
  const after = applyVmAccessChange(owner, change).vmAccess?.network ?? {};
  const inheritedHosts = view.network.map(({ entry }) => entry);
  const wildcards = [
    ...inheritedHosts,
    ...Object.keys(after).filter((entry) => after[entry] === true),
  ];
  const follow = <Value>(
    entries: Readonly<Record<string, Value | null>>,
    isInherited: (name: string, value: Value) => boolean,
  ): Record<string, Value | null> =>
    Object.fromEntries(
      Object.entries(entries).map(([name, value]) => [
        name,
        value !== null && isInherited(name, value) ? null : value,
      ]),
    );
  const inheritedProjects = new Set<string>(view.readableProjects.map((row) => row.projectId));
  const inheritedServers = new Map<string, boolean>(
    view.mcpServers.map(({ name, inherited }) => [name, inherited]),
  );
  const { forge, readableProjects, network, mcpServers, ...rest } = change;
  return {
    ...rest,
    ...(forge === undefined ? {} : { forge: forge === view.forge.inherited ? null : forge }),
    ...(readableProjects === undefined
      ? {}
      : {
          readableProjects: follow(
            readableProjects,
            (name, on) => on === inheritedProjects.has(name),
          ),
        }),
    ...(network === undefined
      ? {}
      : {
          network: follow(network, (entry, on) =>
            on
              ? inheritedHosts.includes(entry)
              : !inheritedHosts.includes(entry) &&
                !wildcards.some((wildcard) => covers(wildcard, entry)),
          ),
        }),
    ...(mcpServers === undefined
      ? {}
      : {
          // A switch for a server that isn't opted in would wait to take effect once it is.
          mcpServers: follow(
            mcpServers,
            (name, on) => !inheritedServers.has(name) || on === inheritedServers.get(name),
          ),
        }),
  };
}

/**
 * Whether `after` lets a project's VM threads do anything `before` didn't, or runs another setup
 * in their VMs. Used for a settings change by someone who may not widen it.
 */
export function widensVmAccess(
  before: ServerSettings,
  after: ServerSettings,
  projectId: ProjectId,
): boolean {
  const old = resolveVmAccess(before, projectId, {});
  const next = resolveVmAccess(after, projectId, {});
  const forgeRank: Record<VmForgeAccess, number> = { off: 0, read: 1, "open-pull-requests": 2 };
  const oldHosts = new Set(old.allowlist);
  const oldCredentials = new Set(old.credentials.map((entry) => JSON.stringify(entry)));
  return (
    forgeRank[next.forge] > forgeRank[old.forge] ||
    [...next.readableProjects].some((project) => !old.readableProjects.has(project)) ||
    next.allowlist.some(
      (entry) => !oldHosts.has(entry) && !old.allowlist.some((wildcard) => covers(wildcard, entry)),
    ) ||
    next.credentials.some((entry) => !oldCredentials.has(JSON.stringify(entry))) ||
    [...next.mcpServers].some((name) => !old.mcpServers.has(name)) ||
    resolveProjectSettings(before, projectId).settings.vmSetupScript !==
      resolveProjectSettings(after, projectId).settings.vmSetupScript
  );
}
