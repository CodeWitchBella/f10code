import { describe, expect, it } from "vite-plus/test";

import { canFallbackLocalFileToPath } from "./folderDrop";

describe("canFallbackLocalFileToPath", () => {
  const allowed = {
    runtimeMode: "full-access" as const,
    runtimeModeCeilingDenial: undefined,
    runtimeModeLimits: [],
    canInsertComposerText: true,
    target: "local" as const,
    vmWorkspace: false,
  };

  it.each([
    // The agent works in its VM, which can't open a path on the host.
    ["VM thread", { ...allowed, vmWorkspace: true }, false],
  ] as const)("handles %s", (_label, input, expected) => {
    expect(canFallbackLocalFileToPath(input)).toBe(expected);
  });
});
