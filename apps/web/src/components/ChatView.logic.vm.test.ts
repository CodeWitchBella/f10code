import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { makeModelDisabledReason } from "./ChatView.logic";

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
