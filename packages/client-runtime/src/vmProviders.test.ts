import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { newThreadProviders } from "@t3tools/shared/vmProviders";

import { instanceRuntimeMode, taskRuntimeModes, vmThreadProviderDenial } from "./vmProviders.ts";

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

  it("keeps what a scheduled task asked for beside what its agent has", () => {
    expect(taskRuntimeModes("approval-required", codex, providers)).toEqual({
      runtimeMode: "full-access",
      chosenRuntimeMode: "approval-required",
    });
    expect(taskRuntimeModes("approval-required", claude, providers)).toEqual({
      runtimeMode: "approval-required",
      chosenRuntimeMode: null,
    });
  });
});

describe("newThreadProviders", () => {
  const ready = { enabled: true, installed: true, status: "ready", auth: { status: "unknown" } };
  const names = (over: Record<string, object>) =>
    newThreadProviders(
      [providers[2]!, providers[3]!, providers[0]!].map(
        (provider) => ({ ...provider, ...ready, ...over[provider.instanceId] }) as never,
      ),
    ).map(({ instanceId }) => instanceId);

  it("leaves out what a VM thread can't start on, unless nothing else is left", () => {
    expect(names({})).toEqual([codex, claude]);
    expect(names({ codex: { status: "error" } })).toEqual([claude]);
    expect(names({ codex: { auth: { status: "unauthenticated" } } })).toEqual([claude]);
    expect(names({ codex: { installed: false }, claude: { enabled: false } })).toEqual([
      codex,
      cursor,
      claude,
    ]);
  });
});
