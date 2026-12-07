import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeModelDisabledReason, resolveBackgroundDraftWorkspaceOptions } from "./ChatView.logic";

describe("makeModelDisabledReason", () => {
  const claude = ProviderInstanceId.make("claude");
  const codex = ProviderInstanceId.make("codex");
  const context = {
    hasStartedSession: false,
    currentModelSelection: { instanceId: claude, model: "claude-haiku-4-5" },
  };

  it("on a VM thread, disables providers that can't run VMs", () => {
    // The server refuses them with a run failure; the picker says why before the user tries.
    const disabledReason = makeModelDisabledReason(context, undefined, [
      { instanceId: claude, supportsVmIsolation: true },
      { instanceId: codex },
    ]);
    expect(disabledReason(claude, "claude-opus-4-1")).toBeNull();
    expect(disabledReason(codex, "gpt-5")).toBe("This provider can't run VM threads.");
    expect(disabledReason(ProviderInstanceId.make("gone"), "x")).toBe(
      "This provider can't run VM threads.",
    );
  });

  it("offers every provider on a host thread", () => {
    expect(makeModelDisabledReason(context)(codex, "gpt-5")).toBeNull();
  });
});

describe("resolveBackgroundDraftWorkspaceOptions", () => {
  it("keeps a VM choice for the fresh draft after a background send", () => {
    // Otherwise the next send from that draft quietly starts a host worktree.
    expect(
      resolveBackgroundDraftWorkspaceOptions({
        envMode: "worktree",
        branch: "main",
        startFromOrigin: true,
        isolation: "vm",
      }),
    ).toEqual({
      envMode: "worktree",
      branch: "main",
      worktreePath: null,
      startFromOrigin: true,
      isolation: "vm",
    });
  });

  it("clears the VM choice for a host workspace", () => {
    expect(
      resolveBackgroundDraftWorkspaceOptions({
        envMode: "local",
        branch: "main",
        startFromOrigin: true,
        isolation: undefined,
      }),
    ).toEqual({
      envMode: "local",
      branch: "main",
      worktreePath: null,
      startFromOrigin: false,
      isolation: null,
    });
  });
});
