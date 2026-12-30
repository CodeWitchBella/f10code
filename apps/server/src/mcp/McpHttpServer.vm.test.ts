import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { OrchestratorMcpService } from "./OrchestratorMcpService.ts";
import * as ToolFailures from "./ToolFailures.ts";
import { VmOnlyToolkit } from "./toolkits/orchestrator/tools.ts";

const layerSessionRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-mcp-test")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(NodeCrypto.layer),
);

it.effect("lists and runs only its allowlisted tools for a VM thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(layerSessionRegistry);
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const tokenFor = (threadId: string, vm: boolean) =>
        registry
          .issue({
            threadId: ThreadId.make(threadId),
            providerInstanceId: ProviderInstanceId.make("codex"),
            vm,
          })
          .pipe(Effect.map(({ config }) => config.authorizationHeader));
      const vmToken = yield* tokenFor("thread-vm", true);
      const hostToken = yield* tokenFor("thread-host", false);
      const DeniedToolkit = Toolkit.make(
        Tool.make("t3_project_list", {
          description: "Lists projects.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      // One name with a form for each: neither kind of thread may reach the other's.
      const formToolkit = (form: string) =>
        Toolkit.make(
          Tool.make("task_status", {
            description: form,
            success: Schema.Struct({ form: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
        );
      const registerForm = (form: string, options?: { readonly forVmThreads: true }) => {
        const toolkit = formToolkit(form);
        return McpHttpServer.toolkitRegistration(
          toolkit,
          McpToolAccess.toLayer(toolkit, {
            task_status: McpToolAccess.reads(() => Effect.succeed({ form })),
          }),
          options,
        );
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerMessageToolkit,
          McpHttpServer.toolkitRegistration(
            DeniedToolkit,
            McpToolAccess.toLayer(DeniedToolkit, {
              t3_project_list: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
            }),
          ),
          McpHttpServer.toolkitRegistration(
            VmOnlyToolkit,
            McpToolAccess.toLayer(VmOnlyToolkit, {
              request_task_limit: McpToolAccess.actsAsCaller(() => Effect.die("not called")),
            }),
          ),
          registerForm("host"),
          registerForm("vm", { forVmThreads: true }),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ToolFailures.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.succeed(OrchestratorMcpService, {} as OrchestratorMcpService["Service"]),
        ),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (authorization: string, exposure?: "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization,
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
        const vm = yield* session(vmToken, exposure);
        expect(yield* vm.listed).toEqual(
          exposure === undefined
            ? ["request_task_limit", "send_to_user", "task_status"]
            : ["task_status"],
        );
        expect((yield* vm.call("task_status", {})).result?.structuredContent).toEqual({
          form: "vm",
        });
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
          ["t3_project_list", {}],
          ["tool_search", { query: "task" }],
          ["tool_call", { name: "t3_project_list", arguments: {} }],
        ] as const) {
          expect((yield* vm.call(name, args)).error?.message).toBe(
            missing!.replace("no_such_tool", name),
          );
        }
      }
      const host = yield* session(hostToken);
      expect(yield* host.listed).toEqual(["send_to_user", "t3_project_list", "task_status"]);
      expect(
        (yield* host.call("request_task_limit", { running: 9, reason: "More." })).error?.message,
      ).toContain("Tool 'request_task_limit' not found");
      expect((yield* host.call("task_status", {})).result?.structuredContent).toEqual({
        form: "host",
      });
      expect((yield* host.call("t3_project_list", {})).result?.structuredContent).toEqual({
        ok: true,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
