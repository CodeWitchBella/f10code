import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { instanceRuntimeMode, vmThreadProviderDenial } from "./vmProviders.ts";

const claude = ProviderInstanceId.make("claude");
const work = ProviderInstanceId.make("claude_work");
const codex = ProviderInstanceId.make("codex");
const cursor = ProviderInstanceId.make("cursor");
const providers = [
  { instanceId: claude, driver: "claudeAgent", supportsVmIsolation: true },
  { instanceId: work, driver: "claudeAgent", supportsVmIsolation: true },
  {
    instanceId: codex,
    driver: "codex",
    supportsVmIsolation: true,
    supportedRuntimeModes: ["full-access"] as const,
  },
  { instanceId: cursor, driver: "cursor" },
].map((provider) => ({ ...provider, driver: ProviderDriverKind.make(provider.driver) }));

describe("vmThreadProviderDenial", () => {
  const thread = {
    isolation: "vm" as const,
    modelSelection: { instanceId: claude, model: "claude-haiku-4-5" },
    latestRun: null,
    itemCount: 0,
  };
  const denied = (over: object, instanceId: ProviderInstanceId) =>
    vmThreadProviderDenial({ ...thread, ...over }, instanceId, providers);

  it("offers what the server accepts", () => {
    expect(denied({}, cursor)).toBe("This provider can't run VM threads.");
    expect(denied({}, ProviderInstanceId.make("gone"))).toBe("This provider can't run VM threads.");
    expect(denied({}, codex)).toBeNull();
    expect(denied({ itemCount: 1 }, codex)).toMatch(/set up for its first agent/);
    expect(denied({ itemCount: 1 }, work)).toBeNull();
    expect(denied({ isolation: "host", itemCount: 1 }, cursor)).toBeNull();
  });
});

describe("instanceRuntimeMode", () => {
  it("keeps the asked mode unless the provider lacks it", () => {
    expect(instanceRuntimeMode("approval-required", codex, providers)).toBe("full-access");
    expect(instanceRuntimeMode("approval-required", claude, providers)).toBe("approval-required");
  });
});
