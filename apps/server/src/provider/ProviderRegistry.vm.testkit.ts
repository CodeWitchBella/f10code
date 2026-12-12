import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettingsModule from "../serverSettings.ts";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import {
  claudeCapabilities,
  defaultClaudeSettings,
  layerMockSpawner,
  layerTestHttpClient,
  layerTestNodeServices,
} from "./ProviderRegistry.test.ts";

// The layer is read lazily: this module is evaluated before ProviderRegistry.test.ts declares it.
it.layer(
  Layer.suspend(() =>
    Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
  ),
)("ProviderRegistry", (it) => {
  describe("checkClaudeProviderStatus", () => {
    // A VM thread's proxy only reaches Anthropic's API with a credential it can read, so other
    // backends and key sources cannot run VM threads.
    const subscription = { subscriptionType: "max", tokenSource: "claude.ai" };
    it.effect.each([
      { name: "a subscription", apiProvider: "firstParty", auth: subscription, vm: true },
      {
        name: "an API key without a probed provider",
        apiProvider: undefined,
        auth: { apiKeySource: "ANTHROPIC_API_KEY" },
        env: { ANTHROPIC_API_KEY: "sk-key" },
        vm: true,
      },
      {
        name: "an API key helper",
        apiProvider: "firstParty",
        auth: { apiKeySource: "apiKeyHelper" },
        vm: false,
      },
      { name: "Bedrock", apiProvider: "bedrock", auth: subscription, vm: false },
      { name: "Vertex", apiProvider: "vertex", auth: subscription, vm: false },
      {
        name: "a custom endpoint",
        apiProvider: "firstParty",
        auth: subscription,
        env: { ANTHROPIC_BASE_URL: "https://gateway.example" },
        vm: false,
      },
    ])("declares VM support for $name: $vm", ({ apiProvider, auth, env, vm }) =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ email: "user@example.com", ...auth, apiProvider }),
          { ANTHROPIC_BASE_URL: "", ...env },
        );
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.supportsVmIsolation === true, vm);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );
  });
});
