import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("ServerSettings VM isolation", () => {
  it("defaults to 4 vCPU, 4 GiB, 20 GiB VMs", () => {
    expect(decodeServerSettings({}).vm).toEqual({
      vcpuCount: 4,
      memoryMib: 4096,
      diskGib: 20,
      idleTimeoutMinutes: 2,
      worktreeMeansVm: false,
    });
    expect(decodeServerSettings({ vm: { vcpuCount: 8 } }).vm).toMatchObject({
      vcpuCount: 8,
      memoryMib: 4096,
    });
    expect(() => decodeServerSettingsPatch({ vm: { idleTimeoutMinutes: 0 } })).toThrow();
  });

  it("drops the image paths older servers saved", () => {
    expect(
      decodeServerSettings({ vm: { imagesDirectory: "/opt/images", vcpuCount: 8 } }).vm,
    ).not.toHaveProperty("imagesDirectory");
  });

  it("needs provider management to change, since it decides what isolates agents", () => {
    expect(requiredScopesForServerSettingsPatch({ vm: { idleTimeoutMinutes: 5 } })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ vm: { worktreeMeansVm: false } })).toEqual([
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
});
