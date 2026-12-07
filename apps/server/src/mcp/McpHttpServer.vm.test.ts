import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as ToolFailures from "./ToolFailures.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");

it.effect("lists and runs only its allowlisted tools for a VM thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (
        token: string,
        vm: boolean,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
          vm,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const scopes = new Map([
        ["vmToken", scopeFor("vmToken", true)],
        ["hostToken", scopeFor("hostToken", false)],
      ]);
      const DeniedToolkit = Toolkit.make(
        Tool.make("delegate_task", {
          description: "Delegates a task.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerMessageToolkit,
          McpHttpServer.toolkitRegistration(
            DeniedToolkit,
            McpToolAccess.toLayer(DeniedToolkit, {
              delegate_task: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ToolFailures.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposure?: "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.text),
                Effect.map((text) =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map(
                      (line) =>
                        JSON.parse(line.replace(/^data: /u, "")) as {
                          readonly id?: number;
                          readonly result?: {
                            readonly tools?: ReadonlyArray<{ readonly name: string }>;
                            readonly structuredContent?: unknown;
                          };
                          readonly error?: { readonly message: string };
                        },
                    )
                    .find((message) => message.id === 2)!,
                ),
              );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) => body.result?.tools?.map((tool) => tool.name).sort()),
            ),
            call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
          };
        });

      for (const exposure of [undefined, "deferred-proxy"] as const) {
        const vm = yield* session("vmToken", exposure);
        expect(yield* vm.listed).toEqual(exposure === undefined ? ["send_to_user"] : []);
        expect(
          (yield* vm.call("send_to_user", { message: "hello" })).result?.structuredContent,
        ).toEqual({
          sentMessage: "hello",
          message: "Shown to the user. Don't repeat it.",
        });
        // A denied tool, the meta tools and a tool that does not exist all answer alike.
        const missing = (yield* vm.call("no_such_tool", {})).error?.message;
        expect(missing).toContain("Tool 'no_such_tool' not found");
        for (const [name, args] of [
          ["delegate_task", {}],
          ["tool_search", { query: "task" }],
          ["tool_call", { name: "delegate_task", arguments: {} }],
        ] as const) {
          expect((yield* vm.call(name, args)).error?.message).toBe(
            missing!.replace("no_such_tool", name),
          );
        }
      }
      const host = yield* session("hostToken");
      expect(yield* host.listed).toEqual(["delegate_task", "send_to_user"]);
      expect((yield* host.call("delegate_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
