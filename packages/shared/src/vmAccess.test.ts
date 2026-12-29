import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ProjectSettingsOverrides,
  type ServerSettings,
  ThreadId,
  VM_ACCESS_MAX_ENTRIES,
  type VmAccessChange,
  VmAccessOverrides,
  vmHostReach,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { clearProjectSettingsOverrides } from "./projectSettings.ts";
import {
  addsTooManyVmEntries,
  applyVmAccessChange,
  resolveVmAccess,
  vmAccessForNewVm,
  vmAccessLostWith,
  vmAccessSettings,
  type VmAccess,
  type VmAccessOwner,
  vmCredentialObstacle,
  vmHostChange,
  vmHostTurnedOff,
  widensVmAccess,
} from "./vmAccess.ts";

const project = ProjectId.make("project-vm");
const shared = ProjectId.make("project-shared");

const isOverrides = Schema.is(VmAccessOverrides);

const withProject = (
  overrides: ProjectSettingsOverrides,
  environment: Partial<ServerSettings> = {},
): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...environment,
  projectSettingsOverrides: { [project]: overrides },
});

describe("VM thread access", () => {
  it("keeps what the thread changed and follows the settings for the rest", () => {
    const before = withProject({ vmNetworkAllowlist: ["npm.example.com", "pypi.example.com"] });
    const owner = applyVmAccessChange(
      {},
      {
        forge: "read",
        readableProjects: { [shared]: true },
        network: { "pypi.example.com": false, "api.example.com": true },
      },
    );
    expect(resolveVmAccess(before, project, owner).allowlist).toEqual([
      "npm.example.com",
      "api.example.com",
    ]);

    // The project drops a host the thread kept, adds the one it added, and adds another.
    const after = withProject({
      vmNetworkAllowlist: ["pypi.example.com", "api.example.com", "new.example.com"],
      vmForgeAccess: "off",
      vmReadableProjects: [project],
    });
    const access = resolveVmAccess(after, project, owner);
    expect(access.allowlist).toEqual(["api.example.com", "new.example.com"]);
    expect(access.forge).toBe("read");
    expect([...access.readableProjects]).toEqual([project, shared]);
    expect(access.view.network).toEqual([
      { entry: "pypi.example.com", on: false, inherited: true, source: "thread" },
      { entry: "api.example.com", on: true, inherited: true, source: "thread" },
      { entry: "new.example.com", on: true, inherited: true, source: "project" },
    ]);
    // The host it added stays when the project no longer has it; reset follows the project again.
    expect(resolveVmAccess(withProject({}), project, owner).allowlist).toEqual(["api.example.com"]);
    expect(applyVmAccessChange(owner, { reset: true })).toEqual({});
  });

  it("hands a thread over to one VM, until the user takes it back", () => {
    const given = ThreadId.make("thread-given");
    const other = ThreadId.make("thread-other");
    const settings = withProject({});
    const readableProjects = { [shared]: true };
    const owner = applyVmAccessChange(
      {},
      { readableProjects, handedOver: { [given]: true, [other]: true } },
    );
    expect([...resolveVmAccess(settings, project, owner).handedOver]).toEqual([given, other]);
    // A VM that its agent starts reads the projects its parent does, not what was handed over.
    expect(vmAccessForNewVm(owner.vmAccess)).toEqual({ readableProjects });
    expect(vmAccessForNewVm({ handedOver: { [given]: true } })).toBeUndefined();

    const taken = applyVmAccessChange(owner, { handedOver: { [given]: null } });
    expect([...resolveVmAccess(settings, project, taken).handedOver]).toEqual([other]);
    expect(applyVmAccessChange(taken, { reset: true })).toEqual({});
  });

  it("takes from a task's VM what the VM it comes from lost, and nothing else", () => {
    const settings = withProject({
      vmForgeAccess: "open-pull-requests",
      vmReadableProjects: [shared],
      vmNetworkAllowlist: ["*.example.com", "npm.test"],
      vmNetworkCredentials: { "*.example.com": { scheme: "bearer", value: "hunter2" } },
    });
    const lose = (change: VmAccessChange, own: VmAccessChange = {}, started: VmAccessChange = {}) =>
      vmAccessLostWith(
        resolveVmAccess(settings, project, applyVmAccessChange({}, started)),
        resolveVmAccess(
          settings,
          project,
          applyVmAccessChange(applyVmAccessChange({}, started), change),
        ),
        resolveVmAccess(settings, project, applyVmAccessChange({}, own)),
      );

    expect(lose({ forge: "read", readableProjects: { [shared]: false } })).toEqual({
      forge: "read",
      readableProjects: { [shared]: false },
    });
    // It already has less, or something the other never had.
    expect(lose({ forge: "read" }, { forge: "off" })).toBeUndefined();
    expect(lose({ network: { "npm.test": false } }, { network: { "extra.test": true } })).toEqual({
      network: { "npm.test": false },
    });
    // One host off takes the wildcard from both, and what only the wildcard gave.
    expect(
      lose(
        { network: { "git.example.com": false } },
        { network: { "git.example.com": true, "api.example.com": true } },
      )?.network,
    ).toEqual({ "*.example.com": false, "git.example.com": false, "api.example.com": false });
    // A wider wildcard that only the task's VM has can't keep it reachable.
    expect(lose({ network: { "npm.test": false } }, { network: { "*.test": true } })).toEqual({
      network: { "npm.test": false },
    });
    // The settings have no such entry, but the wildcard's credential went there.
    expect(lose({ credentials: { "git.example.com": false } })).toEqual({
      credentials: { "git.example.com": false },
    });
    // Following the project again takes what only the thread had.
    expect(
      lose(
        { reset: true },
        { network: { "own.test": true } },
        { forge: "off", network: { "own.test": true } },
      ),
    ).toEqual({ network: { "own.test": false } });
    expect(lose({ network: { "new.test": true } })).toBeUndefined();

    // Stored to compare with, so it says the same without the secrets.
    const stored = { ...settings, ...vmAccessSettings(settings) };
    expect(JSON.stringify(stored)).not.toContain("hunter2");
    expect(
      vmAccessLostWith(
        resolveVmAccess(settings, project, {}),
        resolveVmAccess(stored, project, {}),
        resolveVmAccess(settings, project, {}),
      ),
    ).toBeUndefined();
  });

  it("takes an MCP server from a task's VM also while nobody has the server", () => {
    const settings = withProject({});
    const access = (servers: Record<string, boolean>) =>
      resolveVmAccess(settings, project, { toolOverrides: { mcpServers: servers } });
    const on = access({ docs: true });
    expect(vmAccessLostWith(on, access({}), on)).toEqual({ mcpServers: { docs: false } });
    expect(vmAccessLostWith(on, access({ docs: false }), on)).toEqual({
      mcpServers: { docs: false },
    });
    // Both kept their choice, so both have it again once it is back.
    expect(vmAccessLostWith(on, on, on)).toBeUndefined();
  });

  it("limits what a thread is given, never what it loses", () => {
    const full = Object.fromEntries(
      Array.from({ length: VM_ACCESS_MAX_ENTRIES }, (_, index) => [`host-${index}.test`, true]),
    );
    const adds = (network: Record<string, boolean | null>) =>
      addsTooManyVmEntries({ network: full }, { network });
    expect(adds({ "new.test": true })).toBe(true);
    expect(adds({ "new.test": true, "host-0.test": null })).toBe(false);
    expect(adds({ "new.test": false, "host-0.test": true })).toBe(false);
    const stored = applyVmAccessChange(
      { vmAccess: { network: full } },
      { network: { "new.test": false } },
    ).vmAccess;
    expect(isOverrides(stored)).toBe(true);
  });

  it("stays as narrow as it was chosen when the settings widen later", () => {
    const server = (enabled: boolean) => ({
      mcpServers: {
        docs: {
          enabled,
          vmThreads: true,
          transport: { type: "stdio" as const, command: "docs-mcp", args: [], env: [] },
        },
      },
    });
    const wide = withProject(
      {
        vmNetworkAllowlist: ["api.example.com"],
        vmReadableProjects: [shared],
        vmNetworkCredentials: { "*.example.com": { scheme: "bearer", value: "wide" } },
      },
      server(true),
    );
    // Chosen while the settings gave none of it, and so no different from them.
    const owner = applyVmAccessChange(
      {},
      {
        forge: "off",
        readableProjects: { [shared]: false },
        network: { "api.example.com": false },
        credentials: { "api.example.com": false },
        mcpServers: { docs: false },
      },
    );
    const access = resolveVmAccess(wide, project, owner);
    expect(access.forge).toBe("off");
    expect(access.readableProjects.size).toBe(0);
    expect(access.allowlist).toEqual([]);
    expect(access.mcpServers.size).toBe(0);
    // Without the exact entry the wildcard's would be sent to it.
    expect(access.credentials).toContainEqual({ entry: "api.example.com", credential: null });
    expect(access.view.credentials[1]).toEqual({
      entry: "api.example.com",
      on: false,
      inherited: false,
      source: "thread",
      reachable: false,
    });
  });

  it("never reaches a host the thread turned off, whatever wildcard covers it", () => {
    const settings = withProject({
      vmNetworkAllowlist: ["*.example.com", "exact.example.com", "npm.example.net"],
    });
    const access = resolveVmAccess(settings, project, {
      vmAccess: { network: { "bad.example.com": false, "*.com.example.com": true } },
    });
    expect(access.allowlist).toEqual(["exact.example.com", "npm.example.net", "*.com.example.com"]);
    expect(access.view.network[0]).toEqual({
      entry: "*.example.com",
      on: false,
      inherited: true,
      source: "project",
      blockedBy: "bad.example.com",
    });
    const own = { vmAccess: { network: { "bad.example.com": false } } };
    const allowAt = (host: string) => vmHostTurnedOff(settings, project, own, host);
    expect(allowAt("bad.example.com")).toBe("bad.example.com");
    // Under the wildcard that entry keeps off, so allowing it is up to the thread.
    expect(allowAt("other.example.com")).toBe("other.example.com");
    expect(allowAt("exact.example.com")).toBeNull();
    expect(allowAt("example.org")).toBeNull();
  });

  it("lets the most specific entry of both lists decide", () => {
    const settings = withProject({
      vmNetworkAllowlist: ["*.example.com", "both.test", "git.npm.test", "x.y.test"],
      vmNetworkDownloadHosts: [
        { host: "Api.Example.com." },
        { host: "both.test" },
        { host: "*.npm.test", registry: "npm" },
        { host: "old.npm.test", registry: "npm", audit: false },
        { host: "new.npm.test", registry: "a-later-kind" },
        { host: "*.y.test" },
      ],
    });
    const access = resolveVmAccess(settings, project, {});
    const reach = (host: string) => vmHostReach(access, host);
    expect(reach("www.example.com")).toBe("all");
    expect(reach("api.example.com")).toMatchObject({ host: "api.example.com" });
    expect(reach("both.test")).toMatchObject({ host: "both.test" });
    expect(reach("git.npm.test")).toBe("all");
    expect(reach("x.y.test")).toBe("all");
    expect(reach("z.y.test")).toMatchObject({ host: "*.y.test" });
    expect(reach("other.npm.test")).toMatchObject({ registry: "npm" });
    expect(reach("old.npm.test")).toMatchObject({ audit: false });
    expect(reach("new.npm.test")).toMatchObject({ registry: "a-later-kind" });
    expect(reach("npm.test")).toBe("blocked");
    // Off beats both, and takes the wildcard with it.
    const off = resolveVmAccess(settings, project, {
      vmAccess: { network: { "api.example.com": false, "x.npm.test": false } },
    });
    expect(vmHostReach(off, "api.example.com")).toBe("blocked");
    expect(vmHostReach(off, "www.example.com")).toBe("blocked");
    expect(vmHostReach(off, "other.npm.test")).toBe("blocked");
    expect(vmHostReach(off, "git.npm.test")).toBe("all");
  });

  it("gives a project with one list of its own nothing of the environment's other", () => {
    const environment = {
      vmNetworkAllowlist: ["all.test"],
      vmNetworkDownloadHosts: [{ host: "down.test" }],
    };
    const entries = (overrides: ProjectSettingsOverrides) =>
      resolveVmAccess(withProject(overrides, environment), project, {}).view.network.map(
        ({ entry, source }) => [entry, source],
      );
    expect(entries({})).toEqual([
      ["all.test", "environment"],
      ["down.test", "environment"],
    ]);
    expect(entries({ vmNetworkAllowlist: ["own.test"] })).toEqual([["own.test", "project"]]);
    expect(entries({ vmNetworkDownloadHosts: [{ host: "own.test" }] })).toEqual([
      ["own.test", "project"],
    ]);
  });

  it("keeps the environment's download-only hosts within a list from an older client", () => {
    const environment = {
      vmNetworkAllowlist: ["Same.test", "*.wide.test"],
      vmNetworkDownloadHosts: [
        { host: "same.test", registry: "npm" },
        { host: "one.wide.test" },
        { host: "*.sub.wide.test" },
        { host: "*.held.test" },
        { host: "other.test" },
      ],
    };
    const own = ["Same.test", "*.wide.test", "git.sub.wide.test", "a.held.test"];
    const settings = withProject({ vmNetworkAllowlist: own }, environment);
    const access = resolveVmAccess(settings, project, {});
    const reach = (host: string) => vmHostReach(access, host);
    // It may have been added by somebody who couldn't see that it is download only.
    expect(reach("same.test")).toMatchObject({ registry: "npm" });
    expect(reach("one.wide.test")).toMatchObject({ host: "one.wide.test" });
    expect(reach("x.sub.wide.test")).toMatchObject({ host: "*.sub.wide.test" });
    // The more specific entry decides, as within one list.
    expect(reach("git.sub.wide.test")).toBe("all");
    expect(reach("a.held.test")).toBe("all");
    // Nothing the project's own list doesn't reach.
    expect(reach("b.held.test")).toBe("blocked");
    expect(reach("other.test")).toBe("blocked");

    // An environment that drops one widens the project, a project that answers for both doesn't.
    const without = { ...environment, vmNetworkDownloadHosts: [] };
    expect(
      widensVmAccess(settings, withProject({ vmNetworkAllowlist: own }, without), project),
    ).toBe(true);
    const both = { vmNetworkAllowlist: own, vmNetworkDownloadHosts: [] };
    expect(widensVmAccess(settings, withProject(both, environment), project)).toBe(true);
    expect(
      widensVmAccess(withProject(both, environment), withProject(both, without), project),
    ).toBe(false);
    // What is stored to compare with later says the same.
    const stored = { ...settings, ...vmAccessSettings(settings) };
    expect(resolveVmAccess(stored, project, {}).downloadHosts).toEqual(access.downloadHosts);
    // Reset clears both keys, and the project follows the environment again.
    const reset = clearProjectSettingsOverrides(settings, project, [
      "vmNetworkAllowlist",
      "vmNetworkDownloadHosts",
    ]);
    expect(reset).toBeNull();
    expect(resolveVmAccess(withProject({}, environment), project, {}).downloadHosts).toHaveLength(
      environment.vmNetworkDownloadHosts.length,
    );
  });

  it("stores a VM's own download-only host as one that an older server blocks", () => {
    const settings = withProject({
      vmNetworkAllowlist: ["all.test"],
      vmNetworkDownloadHosts: [{ host: "down.test", registry: "npm" }],
    });
    const change = (owner: VmAccessOwner, ...changes: ReadonlyArray<VmAccessChange>) =>
      changes.reduce<VmAccessOwner>(applyVmAccessChange, owner);
    const reach = (owner: VmAccessOwner, host: string) =>
      vmHostReach(resolveVmAccess(settings, project, owner), host);

    const download = change({}, vmHostChange("all.test", { registry: "npm", audit: false }));
    expect(download.vmAccess).toEqual({
      network: { "all.test": false },
      downloads: { "all.test": { registry: "npm", audit: false } },
    });
    expect(reach(download, "all.test")).toMatchObject({ registry: "npm", audit: false });
    // An older client shows it as on, so its "on" is no choice to allow more; its "off" is one.
    expect(change(download, { network: { "all.test": true } })).toEqual(download);
    expect(change(download, { network: { "all.test": false } }).vmAccess).toEqual({
      network: { "all.test": false },
    });
    for (const reset of [vmHostChange("all.test", null), { downloads: { "all.test": null } }]) {
      expect(change(download, reset).vmAccess).toBeUndefined();
    }

    const all = change({}, vmHostChange("down.test", "all"));
    expect(all.vmAccess).toEqual({
      network: { "down.test": true },
      downloads: { "down.test": false },
    });
    expect(reach(all, "down.test")).toBe("all");
    // Back on after off, without the choice for all requests, it is what the settings say.
    const again = change(all, vmHostChange("down.test", "off"), {
      network: { "down.test": true },
    });
    expect(reach(again, "down.test")).toMatchObject({ registry: "npm" });
    expect(reach(change({}, vmHostChange("down.test", "off")), "down.test")).toBe("blocked");
  });

  it("takes uploads from a task's VM when the VM it comes from loses them", () => {
    const settings = withProject({ vmNetworkAllowlist: ["npm.test", "*.example.com"] });
    const access = (...changes: ReadonlyArray<VmAccessChange>) =>
      resolveVmAccess(settings, project, changes.reduce<VmAccessOwner>(applyVmAccessChange, {}));
    const npm = { registry: "npm" };
    const narrowed = access(vmHostChange("npm.test", npm));
    expect(vmAccessLostWith(access(), narrowed, access())).toEqual(vmHostChange("npm.test", npm));
    expect(vmAccessLostWith(narrowed, access(), narrowed)).toBeUndefined();
    // It loses audits too, but nothing where it already had as little.
    const plain = access(vmHostChange("npm.test", {}));
    expect(vmAccessLostWith(narrowed, plain, narrowed)).toEqual(vmHostChange("npm.test", {}));
    expect(vmAccessLostWith(access(), narrowed, plain)).toBeUndefined();
    // Only one name below a wildcard both have.
    expect(
      vmAccessLostWith(access(), access(vmHostChange("api.example.com", {})), access()),
    ).toEqual(vmHostChange("api.example.com", {}));
  });

  it("never lets a VM do more anywhere by turning entries off, or by what its parent loses", () => {
    const entries = ["*.x.test", "*.a.x.test", "r.x.test", "r.a.x.test", "b.r.x.test"];
    const names = [...entries, "n.x.test", "n.a.x.test", "x.test"];
    let seed = 1;
    const pick = <Value>(values: ReadonlyArray<Value>): Value => {
      seed = (seed * 48271) % 2147483647;
      return values[seed % values.length]!;
    };
    const kinds = [{}, { registry: "npm" }, { registry: "npm", audit: false as const }];
    const rank = (access: VmAccess, name: string) => {
      const reach = vmHostReach(access, name);
      if (typeof reach === "string") return reach === "all" ? 3 : 0;
      return reach.registry === "npm" && reach.audit !== false ? 2 : 1;
    };
    const change = (owner: VmAccessOwner, reaches: ReadonlyArray<"all" | "off" | object | null>) =>
      entries.reduce<VmAccessOwner>((next, entry) => {
        const reach = pick([undefined, ...reaches]);
        return reach === undefined ? next : applyVmAccessChange(next, vmHostChange(entry, reach));
      }, owner);
    for (let round = 0; round < 3000; round++) {
      const settings = withProject({
        vmNetworkAllowlist: entries.filter(() => pick([true, false])),
        vmNetworkDownloadHosts: entries
          .filter(() => pick([true, false]))
          .map((host) => ({ host, ...pick(kinds) })),
      });
      const resolve = (owner: VmAccessOwner) => resolveVmAccess(settings, project, owner);
      const any = ["all", "off", null, ...kinds] as const;
      const child = change({}, any);
      const parent = change({}, any);
      const [had, before] = [resolve(child), resolve(parent)];
      const off = resolve(change(child, ["off"]));
      const after = resolve(change(parent, any));
      const lost = vmAccessLostWith(before, after, had);
      const has = resolve(lost === undefined ? child : applyVmAccessChange(child, lost));
      for (const name of names) {
        const at = `${name} in round ${round}`;
        expect(rank(off, name), at).toBeLessThanOrEqual(rank(had, name));
        expect(rank(has, name), at).toBeLessThanOrEqual(rank(had, name));
        if (rank(after, name) >= rank(before, name)) continue;
        expect(rank(has, name), at).toBeLessThanOrEqual(rank(after, name));
      }
    }
  });

  it("counts a download-only choice against the limit", () => {
    const network = Object.fromEntries(
      Array.from({ length: VM_ACCESS_MAX_ENTRIES }, (_, index) => [`host-${index}.test`, true]),
    );
    const adds = (host: string) => addsTooManyVmEntries({ network }, vmHostChange(host, {}));
    expect(adds("new.test")).toBe(true);
    expect(adds("host-0.test")).toBe(false);
  });

  it("shows credentials without their values, and whether the network lets them be used", () => {
    const settings = withProject({
      vmNetworkAllowlist: ["*.example.com"],
      vmNetworkCredentials: {
        "npm.example.com": { scheme: "bearer", value: "npm-secret" },
        "git.example.net": { scheme: "header", name: "PRIVATE-TOKEN", value: "git-secret" },
      },
    });
    const access = resolveVmAccess(settings, project, {
      vmAccess: { credentials: { "npm.example.com": false } },
    });
    expect(access.credentials.map(({ entry, credential }) => [entry, credential?.value])).toEqual([
      ["npm.example.com", undefined],
      ["git.example.net", "git-secret"],
    ]);
    expect(access.view.credentials).toMatchObject([
      { entry: "npm.example.com", on: false, source: "thread", reachable: true },
      { entry: "git.example.net", name: "PRIVATE-TOKEN", on: true, reachable: false },
    ]);
    expect(JSON.stringify(access.view)).not.toContain("hunter2");
  });

  it("uses a given credential only where the settings have none, on or off", () => {
    const given = [
      { host: "api.example.com", credential: { scheme: "bearer" as const, value: "given-secret" } },
    ];
    const credential = { scheme: "bearer" as const, value: "settings-secret" };
    const decided = (
      vmNetworkCredentials: NonNullable<ProjectSettingsOverrides["vmNetworkCredentials"]>,
      vmAccess: NonNullable<VmAccessOwner["vmAccess"]> = {},
      vmNetworkAllowlist = ["*.example.com"],
    ) => {
      const access = resolveVmAccess(
        withProject({ vmNetworkAllowlist, vmNetworkCredentials }),
        project,
        { vmAccess },
        given,
      );
      expect(JSON.stringify(access.view)).not.toContain("hunter2");
      const [row] = access.view.given!;
      return {
        obstacle: vmCredentialObstacle(access, "api.example.com"),
        used: access.credentials.some(({ vmOnly }) => vmOnly === true),
        reachable: row!.reachable,
        replacedBy: row!.replacedBy,
      };
    };
    const used = { obstacle: "given", used: true, reachable: true, replacedBy: undefined };
    expect(decided({})).toEqual(used);
    // Another host's, or one below it, says nothing about it.
    expect(decided({ "other.example.com": credential, "*.api.example.com": credential })).toEqual(
      used,
    );
    for (const entry of ["api.example.com", "*.example.com"]) {
      const replaced = { used: false, reachable: true, replacedBy: entry };
      expect(decided({ [entry]: credential })).toEqual({ obstacle: "in-settings", ...replaced });
      expect(decided({ [entry]: credential }, { credentials: { [entry]: false } })).toEqual({
        obstacle: "turned-off",
        ...replaced,
      });
    }
    expect(decided({}, {}, [])).toEqual({ ...used, obstacle: "blocked", reachable: false });
  });

  // Each name is a command the host runs for the guest, so only an explicit opt-in counts.
  it("gives a VM thread only stdio servers the environment opted in and the thread has on", () => {
    const stdio = (command: string) => ({ type: "stdio" as const, command, args: [], env: [] });
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        docs: { enabled: true, vmThreads: true, transport: stdio("docs-mcp") },
        notes: { enabled: true, transport: stdio("notes-mcp") },
        off: { enabled: false, vmThreads: true, transport: stdio("off-mcp") },
        tracker: { enabled: true, vmThreads: true, transport: stdio("tracker-mcp") },
        remote: {
          enabled: true,
          vmThreads: true,
          transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
        },
      },
      projectSettingsOverrides: {
        // The project's own `tracker` is another command, so the environment's opt-in stays behind.
        [project]: { mcpServers: { tracker: { enabled: true, transport: stdio("other") } } },
      },
    };
    const names = (projectId: ProjectId | null, mcpServers: Record<string, boolean> = {}) =>
      [
        ...resolveVmAccess(settings, projectId, { toolOverrides: { mcpServers } }).mcpServers,
      ].toSorted();
    expect(names(null)).toEqual(["docs", "tracker"]);
    expect(names(project)).toEqual(["docs"]);
    // A thread switches servers off, or on, but never opts one in.
    expect(names(null, { docs: false, off: true, notes: true })).toEqual(["off", "tracker"]);
    // It still shows the one it can't have: a new thread is refused until that choice is dropped.
    expect(
      resolveVmAccess(settings, null, { toolOverrides: { mcpServers: { notes: true } } }).view
        .mcpServers,
    ).toContainEqual({
      name: "notes",
      on: false,
      inherited: false,
      source: "thread",
      unavailable: true,
    });
  });

  it("notices a project setting that widens by going away", () => {
    const environment = { vmNetworkAllowlist: ["npm.example.com"] };
    const narrowed = withProject({ vmNetworkAllowlist: [] }, environment);
    const inherited = withProject({}, environment);
    expect(widensVmAccess(narrowed, inherited, project)).toBe(true);
    expect(widensVmAccess(inherited, narrowed, project)).toBe(false);
    expect(widensVmAccess(inherited, inherited, project)).toBe(false);
  });

  it("notices a host that may be sent more than before", () => {
    const access = (
      vmNetworkAllowlist: ReadonlyArray<string>,
      vmNetworkDownloadHosts: ProjectSettingsOverrides["vmNetworkDownloadHosts"] = [],
    ) => withProject({ vmNetworkAllowlist, vmNetworkDownloadHosts });
    const host = "npm.example.com";
    const steps = [
      access([]),
      access([], [{ host }]),
      access([], [{ host, registry: "npm" }]),
      access([host]),
      access(["*.example.com"]),
    ];
    steps.forEach((before, from) => {
      steps.forEach((after, to) => {
        expect(widensVmAccess(before, after, project), `${from} to ${to}`).toBe(to > from);
      });
    });
    // Without the entry, the wildcard allows all requests there.
    const held = access(["*.example.com"], [{ host }]);
    expect(widensVmAccess(held, access(["*.example.com"]), project)).toBe(true);
    expect(widensVmAccess(access(["*.example.com"]), held, project)).toBe(false);
    // The other way round, the entry is what allows them.
    const mirror = access([], [{ host: "*.example.com" }]);
    const excepted = access([host], [{ host: "*.example.com" }]);
    expect(widensVmAccess(mirror, excepted, project)).toBe(true);
    expect(widensVmAccess(excepted, mirror, project)).toBe(false);
    // An audit turned off under a wildcard that has it on.
    const npm = { host: "*.example.com", registry: "npm" };
    const quiet = access([], [npm, { host, registry: "npm", audit: false }]);
    expect(widensVmAccess(quiet, access([], [npm]), project)).toBe(true);
  });

  it("notices a raised task limit, also against the one that goes by memory", () => {
    const environment = { vmTaskStartsPerHour: 10 };
    const inherited = withProject({}, environment);
    for (const raised of [
      { vmRunningTasks: 4 },
      { vmTaskStartsPerHour: 11 },
      { vmTaskDepth: 3 },
      { vmTaskVms: 3 },
    ]) {
      expect(widensVmAccess(inherited, withProject(raised, environment), project)).toBe(true);
      expect(widensVmAccess(withProject(raised, environment), inherited, project)).toBe(false);
    }
  });
});
