import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VM_THREAD_TOOLS } from "@t3tools/contracts/vm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- the test calls the tools McpHttpServer registered and registers none.
import * as McpServer from "effect/ai/McpServer";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { CLAUDE_PROVIDER } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { layerAdvertisedTools } from "./AgentContextBudget.test.ts";

const vmThread: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-vm"),
  requestNamespace: "vm-session",
  thread: {
    threadId: ThreadId.make("thread-vm"),
    providerSessionId: "vm-session",
    providerInstanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
    vm: true,
  },
  client: undefined,
  capabilities: new Set(["orchestration", "background-wait"]),
  issuedAt: 0,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "claude-code", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "1" },
  },
  getClient: Effect.die("unused"),
});

// Every tool a later change registers is refused too, unless it is added to the allowlist.
it.effect("a VM thread can call no T3 MCP tool outside its allowlist", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const names = mcp.tools.map(({ tool }) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...VM_THREAD_TOOLS]));
    for (const name of names) {
      if (VM_THREAD_TOOLS.has(name)) continue;
      const refused = yield* mcp
        .callTool({ name, arguments: {} })
        .pipe(
          Effect.flip,
          Effect.provideService(McpInvocationContext.McpInvocationContext, vmThread),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(refused.message).toBe(`Tool '${name}' not found`);
    }
  }).pipe(
    Effect.provide(
      Layer.merge(
        Layer.suspend(() => layerAdvertisedTools),
        McpHttpServer.layerVmThreadTools,
      ).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer)),
    ),
  ),
);
