import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { call, makeSeededThreadsLayer, plan } from "./McpToolAccess.test.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";

// Copied from McpToolAccess.test.ts: its consts are uninitialized while this top level runs.
const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const box = EnvironmentId.make("environment-box");

// The rule above matches parameters by name, so the real tools must still name them that way.
const VmStartingToolkit = Toolkit.make(
  Tool.make("t3_thread_launch", {
    ...probe,
    parameters: ProjectToolkit.tools.t3_thread_launch.parametersSchema,
  }),
  Tool.make("schedule_task", {
    ...probe,
    parameters: OrchestratorToolkit.tools.schedule_task.parametersSchema,
  }),
);
const layerThreads = Layer.suspend(() => makeSeededThreadsLayer());
const layerPeerForwarding = PeerForwarding.layer.pipe(
  Layer.provide(
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({ call: () => Effect.die("unused") }),
    ),
  ),
  Layer.provide(layerThreads),
);
const vmStartingServer = McpHttpServer.toolkitRegistration(
  VmStartingToolkit,
  McpToolAccess.toLayer(VmStartingToolkit, {
    t3_thread_launch: McpToolAccess.startsThreads(
      (input) => input,
      () => Effect.die("unused"),
      "stamped",
    ),
    schedule_task: McpToolAccess.startsThreads(
      () => ({}),
      () => Effect.die("unused"),
      "stamped",
    ),
  }),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(layerPeerForwarding),
  Layer.provideMerge(layerThreads),
);

it.effect.each([
  [
    "t3_thread_launch",
    {
      environmentId: box,
      title: "Isolated",
      workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
    },
  ],
  ["schedule_task", { environmentId: box, projectId: "project", isolation: "vm" }],
  [
    "schedule_task",
    { environmentId: box, projectId: "project", scheduledTaskId: "task", isolation: "vm" },
  ],
] as const)("a linked %s that asks for a VM stays here: %o", ([tool, args]) =>
  call(tool, plan, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe("invalid_request")),
    Effect.provide(vmStartingServer),
  ),
);
