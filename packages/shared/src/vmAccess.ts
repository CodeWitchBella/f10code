import {
  allowsNpmAudit,
  normalizeVmHostName,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
  type ThreadToolOverrides,
  VM_ACCESS_MAX_ENTRIES,
  type VmAccessChange,
  type VmAccessOverrides,
  type VmAccessSource,
  type VmAccessView,
  type VmDownloadAccess,
  vmHostReach,
  type VmNetworkDownloadHost,
  type VmReachableHosts,
  type VmTaskLimit,
  type VmTaskRaise,
  type VmForgeAccess,
  type VmNetworkCredential,
} from "@t3tools/contracts";

import { applyThreadToolOverrides } from "./agentTools.ts";
import { resolveProjectSettings } from "./projectSettings.ts";

/** What a thread stores of its access; both absent when it follows its project's settings. */
export interface VmAccessOwner {
  readonly vmAccess?: VmAccessOverrides | undefined;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

/**
 * A VM thread's access as it is now, which everything that enforces a part of it reads. A host it
 * turned off matches none of the entries it may reach.
 */
export interface VmAccess extends VmReachableHosts {
  readonly view: VmAccessView;
  readonly forge: VmForgeAccess;
  /** Projects whose VM threads the VM may read. */
  readonly readableProjects: ReadonlySet<ProjectId>;
  /** Threads the user handed over to the VM. */
  readonly handedOver: ReadonlySet<ThreadId>;
  /** `null`: the thread goes without one there, also where a wider entry has one. */
  readonly credentials: ReadonlyArray<{
    readonly entry: string;
    readonly credential: VmNetworkCredential | null;
    /** Given to this VM alone, so what it shares with others, such as a setup, goes without it. */
    readonly vmOnly?: true;
  }>;
  readonly mcpServers: ReadonlySet<string>;
  /** Those, and the ones it turned on that aren't available now: they come back on. */
  readonly keptMcpServers: ReadonlySet<string>;
}

/**
 * Where in a thread's access to allow `host`, when its own choices are what block it: the entry it
 * turned off, or `host` itself under a wildcard that is only off because of another entry.
 */
export function vmHostTurnedOff(
  settings: ServerSettings,
  projectId: ProjectId,
  owner: VmAccessOwner,
  host: string,
): string | null {
  const rows = resolveVmAccess(settings, projectId, owner).view.network.filter(
    ({ entry }) => entry === host || covers(entry, host),
  );
  if (rows.some(({ on }) => on)) return null;
  const off = rows.filter(({ blockedBy }) => blockedBy === undefined);
  const chosen = off.find(({ entry }) => entry === host) ?? off[0];
  return chosen?.entry ?? (rows.length === 0 ? null : host);
}

/** The change that lets a thread do `reach` at an entry; `null` follows its project again. */
export function vmHostChange(
  entry: string,
  reach: "all" | "off" | VmDownloadAccess | null,
): VmAccessChange {
  if (reach === null || reach === "off") {
    return { network: { [entry]: reach === null ? null : false } };
  }
  return reach === "all"
    ? { network: { [entry]: true }, downloads: { [entry]: false } }
    : { network: { [entry]: false }, downloads: { [entry]: reach } };
}

/** Whether `wildcard` lets through `entry`, a host or a wildcard itself. */
const covers = (wildcard: string, entry: string) =>
  wildcard.startsWith("*.") && entry !== wildcard && entry.endsWith(wildcard.slice(1));

/**
 * The credential entry that decides for `host`, by the proxy's rule: its own name, else the longest
 * wildcard. One that is off decides too.
 */
const entryFor = <Row extends { readonly entry: string }>(rows: ReadonlyArray<Row>, host: string) =>
  rows
    .filter(({ entry }) => entry === host || covers(entry, host))
    .reduce<Row | undefined>(
      (best, row) =>
        best === undefined ||
        row.entry === host ||
        (best.entry !== host && row.entry.length > best.entry.length)
          ? row
          : best,
      undefined,
    );

/** Why a VM can't be given a credential for `host`, or undefined when it can. */
export function vmCredentialObstacle(
  access: VmReachableHosts & Pick<VmAccess, "credentials">,
  host: string,
): "blocked" | "given" | "in-settings" | "turned-off" | undefined {
  if (vmHostReach(access, host) === "blocked") return "blocked";
  const entry = entryFor(access.credentials, host);
  if (entry === undefined) return undefined;
  if (entry.vmOnly === true) return "given";
  return entry.credential === null ? "turned-off" : "in-settings";
}

const FORGE_RANK: Record<VmForgeAccess, number> = { off: 0, read: 1, "open-pull-requests": 2 };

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
  /** Used only where the settings have none, on or off: what is given never stands in for theirs. */
  given: ReadonlyArray<{ readonly host: string; readonly credential: VmNetworkCredential }> = [],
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

  const settingsDownloads = new Map(
    project.vmNetworkDownloadHosts.map(({ host, ...download }) => [
      normalizeVmHostName(host),
      download,
    ]),
  );
  const ownDownloads = overrides.downloads ?? {};
  const hosts = switches(
    [...project.vmNetworkAllowlist.map(normalizeVmHostName), ...settingsDownloads.keys()],
    // `network` says off beside a download-only choice, for a server that doesn't know those.
    { ...overrides.network, ...onFor(Object.keys(ownDownloads)) },
    settingsSource("vmNetworkAllowlist"),
  );
  const downloadOf = (name: string): VmDownloadAccess | undefined =>
    Object.hasOwn(ownDownloads, name)
      ? ownDownloads[name] || undefined
      : settingsDownloads.get(name);
  const off = hosts.filter((host) => !host.on).map(({ name }) => name);
  const switched = hosts.map(({ name, ...host }) => {
    const blockedBy = host.on ? off.find((entry) => covers(name, entry)) : undefined;
    const download = downloadOf(name);
    const inheritedDownload = settingsDownloads.get(name);
    return {
      entry: name,
      ...host,
      ...(blockedBy === undefined ? {} : { on: false, blockedBy }),
      ...(download === undefined ? {} : { download }),
      ...(inheritedDownload === undefined ? {} : { inheritedDownload }),
    };
  });
  const reachable = switched.filter(({ on }) => on);
  const allowlist = reachable.flatMap(({ entry, download }) =>
    download === undefined ? [entry] : [],
  );
  const downloadHosts = reachable.flatMap(({ entry, download }): Array<VmNetworkDownloadHost> =>
    download === undefined ? [] : [{ host: entry, ...download }],
  );
  const network = switched.map((row) => {
    const downloadOnlyBy =
      row.on && row.download === undefined
        ? downloadHosts.find(({ host }) => covers(host, row.entry))?.host
        : undefined;
    return { ...row, ...(downloadOnlyBy === undefined ? {} : { downloadOnlyBy }) };
  });
  const reaches = (entry: string) =>
    reachable.some(
      ({ entry: allowed }) => allowed === entry || covers(allowed, entry) || covers(entry, allowed),
    );

  const settingsCredentials = new Map(
    Object.entries(project.vmNetworkCredentials).map(([host, credential]) => [
      normalizeVmHostName(host),
      credential,
    ]),
  );
  const credentialsOff = new Set(Object.keys(overrides.credentials ?? {}));
  // One it turned off stays after settings drop it, or a wildcard's would take its place.
  const credentialEntries = [...new Set([...settingsCredentials.keys(), ...credentialsOff])];
  const credentials = credentialEntries.map((entry) => {
    const credential = settingsCredentials.get(entry);
    const on = !credentialsOff.has(entry);
    return {
      entry,
      ...(credential === undefined ? {} : { scheme: credential.scheme }),
      ...(credential?.name === undefined ? {} : { name: credential.name }),
      on,
      inherited: credential !== undefined,
      source: on ? settingsSource("vmNetworkCredentials") : ("thread" as const),
      reachable: reaches(entry),
    };
  });

  const givenRows = given.map(({ host, credential }) => ({
    host,
    credential,
    replacedBy: entryFor(credentials, host)?.entry,
  }));

  const readableProjects = switches(
    project.vmReadableProjects,
    overrides.readableProjects ?? {},
    settingsSource("vmReadableProjects"),
  ).map(({ name, ...row }) => ({ projectId: name as ProjectId, ...row }));
  const handedOver = Object.keys(overrides.handedOver ?? {}).map((id) => id as ThreadId);

  // Only the environment opts a server in: a project's own server of the same name isn't it.
  const optedIn = (servers: ServerSettings["mcpServers"]) =>
    Object.entries(servers).filter(
      ([, server]) => server.vmThreads === true && server.transport.type === "stdio",
    );
  const effective = applyThreadToolOverrides(project, owner.toolOverrides).mcpServers;
  const ownServers = owner.toolOverrides?.mcpServers ?? {};
  const servers = optedIn(project.mcpServers).map(([name, server]) => ({
    name,
    on: effective[name]!.enabled,
    inherited: server.enabled,
    source: Object.hasOwn(ownServers, name)
      ? ("thread" as const)
      : Object.hasOwn(projectServers ?? {}, name)
        ? ("project" as const)
        : ("environment" as const),
  }));
  const offered = new Set(servers.map(({ name }) => name));
  const mcpServers = [
    ...servers,
    ...Object.keys(ownServers)
      .filter((name) => !offered.has(name))
      .map((name) => ({
        name,
        on: false,
        inherited: false,
        source: "thread" as const,
        unavailable: true as const,
      })),
  ];

  const forge = overrides.forge ?? project.vmForgeAccess;
  return {
    view: {
      forge: {
        value: forge,
        inherited: project.vmForgeAccess,
        source: overrides.forge === undefined ? settingsSource("vmForgeAccess") : "thread",
      },
      readableProjects,
      handedOver: handedOver.map((threadId) => ({ threadId })),
      network,
      credentials,
      ...(givenRows.length === 0
        ? {}
        : {
            given: givenRows.map(({ host, credential: { scheme, name }, replacedBy }) => ({
              host,
              scheme,
              ...(name === undefined ? {} : { name }),
              reachable: reaches(host),
              ...(replacedBy === undefined ? {} : { replacedBy }),
            })),
          }),
      mcpServers,
    },
    forge,
    readableProjects: new Set(
      readableProjects.filter(({ on }) => on).map((project) => project.projectId),
    ),
    handedOver: new Set(handedOver),
    allowlist,
    downloadHosts,
    credentials: [
      ...credentialEntries.map((entry) => ({
        entry,
        credential: credentialsOff.has(entry) ? null : settingsCredentials.get(entry)!,
      })),
      ...givenRows
        .filter(({ replacedBy }) => replacedBy === undefined)
        .map(({ host, credential }) => ({ entry: host, credential, vmOnly: true as const })),
    ],
    mcpServers: new Set(mcpServers.filter(({ on }) => on).map(({ name }) => name)),
    keptMcpServers: new Set(
      mcpServers.filter(({ name, on }) => on || ownServers[name] === true).map(({ name }) => name),
    ),
  };
}

/**
 * The access a VM that an agent starts gets of its parent's. A thread was handed over to one VM: only
 * the user widens what others may read, and the agent can put what a task needs in the task.
 */
export function vmAccessForNewVm(
  access: VmAccessOverrides | undefined,
): VmAccessOverrides | undefined {
  if (access?.handedOver === undefined) return access;
  const { handedOver: _handedOver, ...copied } = access;
  return Object.keys(copied).length === 0 ? undefined : copied;
}

/** How much a VM may do at an entry; a wildcard stands for the names below it that no other has. */
const reachRank = (access: VmReachableHosts, entry: string) => {
  const reach = vmHostReach(access, entry);
  if (reach === "blocked") return 0;
  return reach === "all" ? 3 : allowsNpmAudit(reach) ? 2 : 1;
};

/** Every host either may reach is reached alike to one of these. */
const reachableEntries = (...accesses: ReadonlyArray<VmReachableHosts>) => [
  ...new Set(
    accesses.flatMap(({ allowlist, downloadHosts }) => [
      ...allowlist,
      ...downloadHosts.map(({ host }) => host),
    ]),
  ),
];

/** Whether requests to `entry` get a credential of the settings. */
const sendsCredential = (access: VmAccess, entry: string) =>
  entryFor(
    access.credentials.filter(({ vmOnly }) => vmOnly !== true),
    entry,
  )?.credential != null;

const offFor = (names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, false as const]));

const onFor = (names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, true as const]));

/**
 * What a VM made for a task must turn off once the VM it comes from went from `before` to `after`:
 * what that one lost and this one still has. Undefined when that is nothing. It never gives any, and
 * what the user gave only this one stays.
 */
export function vmAccessLostWith(
  before: VmAccess,
  after: VmAccess,
  access: VmAccess,
): VmAccessChange | undefined {
  const network = reachableEntries(access, before, after).filter((entry) => {
    const left = reachRank(after, entry);
    return left < reachRank(before, entry) && left < reachRank(access, entry);
  });
  const downloads = network.flatMap((entry) => {
    const reach = vmHostReach(after, entry);
    if (typeof reach === "string") return [];
    const { registry, audit } = reach;
    return [
      [
        entry,
        {
          ...(registry === undefined ? {} : { registry }),
          ...(audit === undefined ? {} : { audit }),
        },
      ] as const,
    ];
  });
  const credentials = [
    ...new Set([...before.credentials, ...after.credentials].map(({ entry }) => entry)),
  ].filter(
    (entry) =>
      sendsCredential(before, entry) &&
      !sendsCredential(after, entry) &&
      sendsCredential(access, entry),
  );
  const readableProjects = [...before.readableProjects].filter(
    (id) => !after.readableProjects.has(id) && access.readableProjects.has(id),
  );
  const mcpServers = [...before.keptMcpServers].filter(
    (name) => !after.keptMcpServers.has(name) && access.keptMcpServers.has(name),
  );
  const forge =
    FORGE_RANK[after.forge] < FORGE_RANK[before.forge] &&
    FORGE_RANK[after.forge] < FORGE_RANK[access.forge];
  const change: VmAccessChange = {
    ...(forge ? { forge: after.forge } : {}),
    ...(readableProjects.length === 0 ? {} : { readableProjects: offFor(readableProjects) }),
    ...(network.length === 0 ? {} : { network: offFor(network) }),
    ...(downloads.length === 0 ? {} : { downloads: Object.fromEntries(downloads) }),
    ...(credentials.length === 0 ? {} : { credentials: offFor(credentials) }),
    ...(mcpServers.length === 0 ? {} : { mcpServers: offFor(mcpServers) }),
  };
  return Object.keys(change).length === 0 ? undefined : change;
}

/** The settings that VM threads' access comes from. */
export type VmAccessSettings = Pick<
  ServerSettings,
  | "vmForgeAccess"
  | "vmReadableProjects"
  | "vmNetworkAllowlist"
  | "vmNetworkDownloadHosts"
  | "vmNetworkCredentials"
  | "mcpServers"
  | "projectSettingsOverrides"
>;

/**
 * What says how much access `settings` give, to compare later ones with. No secret, and nothing of
 * a server but whether it is on: this gets stored.
 */
export function vmAccessSettings(settings: VmAccessSettings): VmAccessSettings {
  const transport = { type: "stdio" as const, command: "-", args: [], env: [] };
  const bare = (credentials: ServerSettings["vmNetworkCredentials"]) =>
    Object.fromEntries(
      Object.keys(credentials).map((host) => [host, { scheme: "bearer" as const, value: "-" }]),
    );
  return {
    vmForgeAccess: settings.vmForgeAccess,
    vmReadableProjects: settings.vmReadableProjects,
    vmNetworkAllowlist: settings.vmNetworkAllowlist,
    vmNetworkDownloadHosts: settings.vmNetworkDownloadHosts,
    vmNetworkCredentials: bare(settings.vmNetworkCredentials),
    mcpServers: Object.fromEntries(
      Object.entries(settings.mcpServers)
        .filter(([, server]) => server.vmThreads === true && server.transport.type === "stdio")
        .map(([name, { enabled }]) => [name, { enabled, vmThreads: true, transport }]),
    ),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(settings.projectSettingsOverrides).map(([projectId, own]) => [
        projectId,
        {
          ...(own.vmForgeAccess === undefined ? {} : { vmForgeAccess: own.vmForgeAccess }),
          ...(own.vmReadableProjects === undefined
            ? {}
            : { vmReadableProjects: own.vmReadableProjects }),
          ...(own.vmNetworkAllowlist === undefined
            ? {}
            : { vmNetworkAllowlist: own.vmNetworkAllowlist }),
          ...(own.vmNetworkDownloadHosts === undefined
            ? {}
            : { vmNetworkDownloadHosts: own.vmNetworkDownloadHosts }),
          ...(own.vmNetworkCredentials === undefined
            ? {}
            : { vmNetworkCredentials: bare(own.vmNetworkCredentials) }),
          ...(own.mcpServers === undefined
            ? {}
            : {
                mcpServers: Object.fromEntries(
                  Object.entries(own.mcpServers).map(([name, server]) => [
                    name,
                    {
                      enabled: server.enabled,
                      ...(server.transport === undefined ? {} : { transport }),
                    },
                  ]),
                ),
              }),
        },
      ]),
    ),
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

/** One entry's `network` and `downloads` are one choice, which these keep together. */
function applyHostChange(
  current: Pick<VmAccessOverrides, "network" | "downloads">,
  change: Pick<VmAccessChange, "network" | "downloads">,
): Pick<VmAccessOverrides, "network" | "downloads"> {
  const network = new Map(Object.entries(current.network ?? {}));
  const downloads = new Map(Object.entries(current.downloads ?? {}));
  const alsoSays = (part: "network" | "downloads", entry: string) =>
    Object.hasOwn(change[part] ?? {}, entry);
  for (const [entry, on] of Object.entries(change.network ?? {})) {
    if (on === true) {
      // Download only is on, so a client that doesn't know it changes nothing by turning it on.
      if (!downloads.get(entry) || alsoSays("downloads", entry)) network.set(entry, true);
      continue;
    }
    downloads.delete(entry);
    if (on === null) network.delete(entry);
    else network.set(entry, false);
  }
  for (const [entry, download] of Object.entries(change.downloads ?? {})) {
    if (download !== null) {
      downloads.set(entry, download);
      network.set(entry, download === false);
    } else if (downloads.delete(entry) && !alsoSays("network", entry)) network.delete(entry);
  }
  return {
    ...(network.size === 0 ? {} : { network: Object.fromEntries(network) }),
    ...(downloads.size === 0 ? {} : { downloads: Object.fromEntries(downloads) }),
  };
}

/**
 * What a thread stores after `change`; a part with nothing changed is undefined, which clears it.
 * A choice equal to the settings' is kept: dropped, it would follow them once they widen.
 */
export function applyVmAccessChange(
  owner: VmAccessOwner,
  change: VmAccessChange,
): Required<VmAccessOwner> {
  const current = change.reset === true ? {} : (owner.vmAccess ?? {});
  const forge = change.forge === undefined ? current.forge : (change.forge ?? undefined);
  const readableProjects = applySwitches(current.readableProjects, change.readableProjects);
  const handedOver = applySwitches<true>(current.handedOver, change.handedOver);
  const credentials = applySwitches<false>(current.credentials, change.credentials);
  const vmAccess: VmAccessOverrides = {
    ...(forge === undefined ? {} : { forge }),
    ...(readableProjects === undefined ? {} : { readableProjects }),
    ...(handedOver === undefined ? {} : { handedOver }),
    ...applyHostChange(current, change),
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

/** Whether a change gives a thread more entries than it may have. One that only takes never does. */
export function addsTooManyVmEntries(
  current: VmAccessOverrides | undefined,
  change: VmAccessChange,
): boolean {
  const next = applyVmAccessChange({ vmAccess: current }, change).vmAccess;
  // Each host with a download choice is in `network` too.
  const given = {
    readableProjects: change.readableProjects,
    handedOver: change.handedOver,
    network: { ...change.network, ...onFor(Object.keys(change.downloads ?? {})) },
  };
  return (["readableProjects", "handedOver", "network"] as const).some((part) => {
    const own: Readonly<Record<string, boolean>> = current?.[part] ?? {};
    const after = next?.[part] ?? {};
    return (
      Object.keys(after).length > VM_ACCESS_MAX_ENTRIES &&
      Object.entries(given[part] ?? {}).some(
        ([name, on]) => on === true && !Object.hasOwn(own, name) && Object.hasOwn(after, name),
      )
    );
  });
}

/**
 * What the environment's server runs, the only one that can be opted in. Its variables count:
 * `NODE_OPTIONS` or `PATH` makes the same command run something else.
 */
const vmServerCommand = (settings: ServerSettings, name: string) => {
  const transport = settings.mcpServers[name]?.transport;
  if (transport?.type !== "stdio") return "";
  const env = transport.env.map(({ name, value, sensitive }) =>
    JSON.stringify([name, value, sensitive]),
  );
  return JSON.stringify([transport.command, transport.args, env.sort()]);
};

/**
 * One Claude needs a few hundred MiB, and what it builds and tests needs more, so each task that
 * runs beside the VM's first thread wants a GiB of its memory.
 */
export const automaticVmRunningTasks = (memoryMib: number): number =>
  Math.min(8, Math.max(1, Math.floor(memoryMib / 1024) - 1));

export interface VmTaskLimits {
  readonly running: number;
  readonly startsPerHour: number;
  readonly depth: number;
  /** Tasks with a VM of their own. */
  readonly vms: number;
}

/** How much the agents in one of a project's VMs, and in those made for their tasks, may delegate. */
export function vmTaskLimits(settings: ServerSettings, projectId: ProjectId | null): VmTaskLimits {
  const { settings: project } = resolveProjectSettings(settings, projectId);
  return {
    running: project.vmRunningTasks ?? automaticVmRunningTasks(project.vm.memoryMib),
    startsPerHour: project.vmTaskStartsPerHour,
    depth: project.vmTaskDepth,
    vms: project.vmTaskVms,
  };
}

const atLeast = (setting: number, raised: VmTaskLimit | undefined) =>
  raised === "unlimited" ? Infinity : Math.max(setting, raised ?? 0);

/** The limits of VMs whose agents the user allowed more. No limit is `Infinity`, never on the wire. */
export const raisedVmTaskLimits = (limits: VmTaskLimits, raise: VmTaskRaise): VmTaskLimits => ({
  ...limits,
  running: atLeast(limits.running, raise.running),
  startsPerHour: atLeast(limits.startsPerHour, raise.startsPerHour),
});

/**
 * Whether `after` lets a project's VM threads do anything `before` didn't, or runs another setup
 * in their VMs. Used for a settings change by someone who may not widen it. An MCP server that is
 * newly opted in counts even while off, since a thread may have it on; so does another
 * command or environment for one.
 */
export function widensVmAccess(
  before: ServerSettings,
  after: ServerSettings,
  projectId: ProjectId | null,
): boolean {
  const old = resolveVmAccess(before, projectId, {});
  const next = resolveVmAccess(after, projectId, {});
  const oldLimits = vmTaskLimits(before, projectId);
  const nextLimits = vmTaskLimits(after, projectId);
  const oldCredentials = new Set(old.credentials.map((entry) => JSON.stringify(entry)));
  return (
    nextLimits.running > oldLimits.running ||
    nextLimits.startsPerHour > oldLimits.startsPerHour ||
    nextLimits.depth > oldLimits.depth ||
    nextLimits.vms > oldLimits.vms ||
    FORGE_RANK[next.forge] > FORGE_RANK[old.forge] ||
    [...next.readableProjects].some((project) => !old.readableProjects.has(project)) ||
    // Also those of `old`: without a download-only entry, a wildcard can allow more there.
    reachableEntries(old, next).some((entry) => reachRank(next, entry) > reachRank(old, entry)) ||
    next.credentials.some((entry) => !oldCredentials.has(JSON.stringify(entry))) ||
    next.view.mcpServers.some(({ name, on }) => {
      const known = old.view.mcpServers.find((server) => server.name === name);
      return (
        known === undefined ||
        (on && !known.on) ||
        vmServerCommand(before, name) !== vmServerCommand(after, name)
      );
    }) ||
    resolveProjectSettings(before, projectId).settings.vmSetupScript !==
      resolveProjectSettings(after, projectId).settings.vmSetupScript
  );
}
