import { describe, expect, it } from "vite-plus/test";

import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  resolveCompatibleRuntimeMode,
} from "./runtimeModeConfig";

describe("draftSupportedRuntimeModes", () => {
  const fullAccessOnly = {
    instanceId: "codex",
    supportedRuntimeModes: ["full-access"],
  } as const;
  const noAuto = {
    instanceId: "muse",
    supportedRuntimeModes: ["approval-required", "full-access"],
  } as const;
  const everyMode = { instanceId: "claude" };
  const providers = [fullAccessOnly, noAuto, everyMode];

  it.each([
    {
      label: "one provider has only Full access",
      selections: [everyMode, noAuto, fullAccessOnly],
      expected: ["full-access"],
    },
    {
      label: "one provider reports no modes",
      selections: [everyMode, noAuto],
      expected: ["approval-required", "full-access"],
    },
  ])("offers a multi-model draft what all can run in when $label", ({ selections, expected }) => {
    const modes = draftSupportedRuntimeModes(undefined, selections, providers);
    expect(resolveCompatibleRuntimeMode("full-access", modes).modes).toEqual(expected);
  });
});

describe("draftRuntimeModeLimitsInstance", () => {
  const claude = { instanceId: "claude" };
  const codex = { instanceId: "codex" };

  it.each([
    { label: "no multi-model selection", selections: null, expected: "active" },
    { label: "models that share one provider", selections: [claude, claude], expected: "claude" },
    { label: "models on different providers", selections: [claude, codex], expected: undefined },
  ])("checks the limits of the provider every thread uses: $label", ({ selections, expected }) => {
    expect(draftRuntimeModeLimitsInstance("active", selections)).toBe(expected);
  });
});
