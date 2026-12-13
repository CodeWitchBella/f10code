import { describe, expect, it } from "vite-plus/test";

import { filterAvailableSettingsSearchItems, searchSettings } from "./settingsSearch";

describe("searchSettings", () => {
  it("finds the VM settings by the titles shown on their pages", () => {
    for (const [title, id] of [
      ["VM isolation", "vm-isolation"],
      ["Require isolation", "vm-require-isolation"],
      ["VM threads only", "vm-threads-only"],
      ["Worktree means VM", "vm-worktree-means-vm"],
      ["Your Claude config in VMs", "vm-sync-user-config"],
      ["MCP servers in VMs", "vm-mcp-servers"],
      ["Open VM threads in Zed", "vm-editor-ssh"],
      ["VM network allowlist", "vm-network-allowlist"],
      ["VM network credentials", "vm-network-credentials"],
      ["VM setup", "vm-setup-script"],
    ] as const) {
      expect(searchSettings(title)[0]?.id, title).toBe(id);
    }
  });

  it.each([
    { where: "with no VM server in the sandbox", any: false, all: false },
    { where: "with some VM servers in the sandbox", any: true, all: false },
    { where: "with every VM server in the sandbox", any: true, all: true },
  ])("offers what sandbox mode decides for VMs $where", ({ any, all }) => {
    const ids = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasVmIsolationEnvironment: true,
      anyEnvironmentSandboxed: any,
      vmSettingsForcedBySandbox: all,
    }).map((item) => item.id);
    for (const forced of ["vm-require-isolation", "vm-threads-only", "vm-worktree-means-vm"]) {
      expect(ids.includes(forced), forced).toBe(!all);
    }
    expect(ids.includes("vm-remove-setup")).toBe(any);
  });
});
