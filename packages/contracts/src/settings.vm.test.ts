import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";
import { VmAccessChange, type VmNetworkCredentials } from "./vm.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("ServerSettings VM isolation", () => {
  it("defaults to 4 vCPU, 4 GiB, 20 GiB VMs", () => {
    expect(decodeServerSettings({}).vm).toEqual({
      vcpuCount: 4,
      memoryMib: 4096,
      diskGib: 20,
      idleTimeoutMinutes: 2,
      syncUserConfig: true,
      editorSshKeys: [],
    });
    expect(decodeServerSettings({ vm: { vcpuCount: 8 } }).vm).toMatchObject({
      vcpuCount: 8,
      memoryMib: 4096,
    });
    expect(() => decodeServerSettingsPatch({ vm: { idleTimeoutMinutes: 0 } })).toThrow();
    // Each key becomes a line of the guest's authorized keys, so options or a newline can't ride in.
    const editorSshKey = (publicKey: string) =>
      decodeServerSettingsPatch({
        vm: { editorSshKeys: [{ publicKey, fingerprint: "SHA256:x" }] },
      });
    expect(() => editorSshKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==")).not.toThrow();
    expect(() => editorSshKey('command="sh" ssh-ed25519 AAAA')).toThrow();
    expect(() => editorSshKey("ssh-ed25519 AAAA\nssh-ed25519 BBBB")).toThrow();
  });

  it("drops what older servers saved and older clients still send", () => {
    const old = {
      imagesDirectory: "/opt/images",
      vmThreadsOnly: false,
      worktreeMeansVm: false,
      vcpuCount: 8,
    };
    expect(decodeServerSettingsPatch({ vm: old }).vm).toEqual({ vcpuCount: 8 });
    const { vm } = decodeServerSettings({ vm: old });
    expect(Object.keys(vm)).toEqual(Object.keys(decodeServerSettings({}).vm));
  });

  it("needs provider management to change, since it decides what isolates agents", () => {
    expect(requiredScopesForServerSettingsPatch({ vm: { idleTimeoutMinutes: 5 } })).toEqual([
      AuthProvidersManageScope,
    ]);
  });

  it("keeps a per-project network allowlist of host names, which only provider managers widen", () => {
    const project = ProjectId.make("vm-project");
    const allowlist = ["registry.npmjs.org", "*.githubusercontent.com", "Docs.Example.COM"];
    expect(decodeServerSettings({}).vmNetworkAllowlist).toEqual([]);
    expect(
      decodeServerSettings({
        projectSettingsOverrides: { [project]: { vmNetworkAllowlist: allowlist } },
      }).projectSettingsOverrides[project]?.vmNetworkAllowlist,
    ).toEqual(allowlist);
    for (const entry of [
      "1.2.3.4",
      "*.com",
      "localhost",
      "*",
      "a..b.com",
      "-x.example.com",
      "x.example.com:443",
      "*.*.example.com",
    ]) {
      expect(() => decodeServerSettingsPatch({ vmNetworkAllowlist: [entry] }), entry).toThrow();
    }
    expect(requiredScopesForServerSettingsPatch({ vmNetworkAllowlist: allowlist })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [project]: { vmNetworkAllowlist: allowlist } },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });

  it("takes a host once on the allowlist when it is download only", () => {
    const project = ProjectId.make("vm-project");
    const hosts = [
      "github.com",
      { host: "registry.npmjs.org", registry: "npm", audit: false as const },
      { host: "*.example.com", registry: "a-later-kind" },
    ];
    expect(decodeServerSettings({ vmNetworkAllowlist: hosts }).vmNetworkAllowlist).toEqual(hosts);
    const patch = (...entries: ReadonlyArray<unknown>) => ({ vmNetworkAllowlist: entries });
    expect(() =>
      decodeServerSettingsPatch(patch("A.example.com", { host: "a.example.com" })),
    ).toThrow();
    // Lists stored before still load.
    expect(() => decodeServerSettingsPatch(patch("a.example.com", "A.example.com"))).not.toThrow();
    const overrides = { projectSettingsOverrides: { [project]: { vmNetworkAllowlist: hosts } } };
    expect(requiredScopesForServerSettingsPatch(overrides)).toEqual([
      AuthSettingsWriteScope,
      AuthProvidersManageScope,
    ]);
  });

  it("keeps VM network credentials by host, which only provider managers change", () => {
    const project = ProjectId.make("vm-project");
    const credentials: VmNetworkCredentials = {
      "pypi.example.com": { scheme: "basic", name: "__token__", value: "pypi-AgEI" },
      "*.example.org": { scheme: "bearer", value: "token" },
      "gitlab.example.com": { scheme: "header", name: "PRIVATE-TOKEN", value: "glpat" },
    };
    expect(decodeServerSettings({}).vmNetworkCredentials).toEqual({});
    expect(
      decodeServerSettings({
        projectSettingsOverrides: { [project]: { vmNetworkCredentials: credentials } },
      }).projectSettingsOverrides[project]?.vmNetworkCredentials,
    ).toEqual(credentials);
    for (const [host, credential] of [
      ["1.2.3.4", { scheme: "bearer", value: "x" }],
      ["pypi.example.com", { scheme: "basic", name: "a:b", value: "x" }],
      ["pypi.example.com", { scheme: "bearer", name: "user", value: "x" }],
      ["pypi.example.com", { scheme: "header", value: "x" }],
      ["pypi.example.com", { scheme: "header", name: "Host", value: "x" }],
      ["pypi.example.com", { scheme: "header", name: "bad name", value: "x" }],
      ["pypi.example.com", { scheme: "bearer", value: "x\r\nEvil: 1" }],
    ] as const) {
      expect(
        () => decodeServerSettingsPatch({ vmNetworkCredentials: { [host]: credential } }),
        JSON.stringify(credential),
      ).toThrow();
    }
    expect(requiredScopesForServerSettingsPatch({ vmNetworkCredentials: credentials })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [project]: { vmNetworkCredentials: credentials } },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });

  it("keeps per-project VM setup, which only provider managers change since it runs as root", () => {
    const project = ProjectId.make("vm-project");
    const vmSetup = { copy: ["*.lock"], run: "true" };
    expect(decodeServerSettings({}).vmSetup).toEqual({ copy: [], run: "" });
    expect(
      decodeServerSettings({
        projectSettingsOverrides: { [project]: { vmSetup: { ...vmSetup, run: "  true\n" } } },
      }).projectSettingsOverrides[project]?.vmSetup,
    ).toEqual(vmSetup);
    expect(requiredScopesForServerSettingsPatch({ vmSetup })).toEqual([AuthProvidersManageScope]);
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrides: { [project]: { vmSetup } },
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });

  it("lets VM threads open pull requests and read no project, until a provider manager says otherwise", () => {
    const project = ProjectId.make("vm-project");
    expect(decodeServerSettings({})).toMatchObject({
      vmForgeAccess: "open-pull-requests",
      vmReadableProjects: [],
    });
    for (const change of [{ vmForgeAccess: "read" }, { vmReadableProjects: [project] }] as const) {
      expect(requiredScopesForServerSettingsPatch(change)).toEqual([AuthProvidersManageScope]);
      expect(
        requiredScopesForServerSettingsPatch({ projectSettingsOverrides: { [project]: change } }),
      ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
    }
  });

  it("bounds what a VM may delegate, which only provider managers change", () => {
    const project = ProjectId.make("vm-project");
    expect(decodeServerSettings({})).toMatchObject({
      vmRunningTasks: null,
      vmTaskStartsPerHour: 30,
      vmTaskDepth: 2,
      vmTaskVms: 2,
    });
    for (const change of [
      { vmRunningTasks: null },
      { vmTaskStartsPerHour: 100 },
      { vmTaskDepth: 1 },
      { vmTaskVms: 0 },
    ] as const) {
      expect(requiredScopesForServerSettingsPatch(change)).toEqual([AuthProvidersManageScope]);
      expect(
        requiredScopesForServerSettingsPatch({ projectSettingsOverrides: { [project]: change } }),
      ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
    }
  });

  it("refuses a thread's access change for something that is no host", () => {
    const isChange = Schema.is(VmAccessChange);
    expect(isChange({ network: { "*.example.com": true, "api.example.com": null } })).toBe(true);
    for (const entry of ["127.0.0.1", "localhost", "API.example.com", "a.example.com:22"]) {
      expect(isChange({ network: { [entry]: true } }), entry).toBe(false);
    }
  });
});
