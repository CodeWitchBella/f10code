import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { CLAUDE_TEST_RUNTIME_POLICY, captureSdkExecutablePaths } from "./ClaudeAdapterV2.test.ts";

describe("ClaudeAdapterV2 VM threads", () => {
  it.effect("opens a VM thread's turns in its VM with a mirror under the T3 home", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { openInputs, runtime } = yield* captureSdkExecutablePaths(
          "/home/host-user/.local/bin/claude",
          [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-api-host-secret", sensitive: true }],
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...CLAUDE_TEST_RUNTIME_POLICY,
            isolation: "vm",
          }),
        );
        const [opened] = openInputs;
        assert.equal(opened?.vm?.branch, "t3/vm-thread");
        assert.equal(opened?.vm?.execution.guestAuth, "apiKey");
        assert.match(
          opened?.vm?.execution.mirrorDir ?? "",
          /\/vm\/mirrors\/thread-claude-binary-path$/u,
        );
        assert.equal(opened?.options.cwd, "/workspace");
        assert.equal(opened?.options.pathToClaudeCodeExecutable, "/usr/local/bin/claude");
        assert.deepEqual(opened?.options.additionalDirectories, [
          "/workspace",
          "/home/agent/.t3/attachments",
        ]);
        assert.isUndefined(opened?.options.mcpServers);
        // Compaction forks and reopens the session on the host.
        assert.isUndefined(runtime.prepareCompaction);
        assert.isUndefined(runtime.applyPreparedCompaction);
        assert.isUndefined(runtime.discardPreparedCompaction);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
  );
});
