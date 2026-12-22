import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { VmBlockedRequest } from "@t3tools/vm-firecracker/proxy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmNetworkProxy from "./VmNetworkProxy.ts";
import { loadVmReplay, VM_REPLAY_INSTANCE_ID } from "./vmReplay.ts";

const project = ProjectId.make("project-vm");
const otherProject = ProjectId.make("project-other");
const instance = ProviderInstanceId.make("claude_work");

const blocked = (threadId: string, hostname: string): VmBlockedRequest => ({
  threadId: ThreadId.make(threadId),
  hostname,
  method: "CONNECT",
});

describe("VmNetworkProxy", () => {
  it.effect(
    "lets a thread reach its own project's allowlist and repository with its own provider's credential",
    () =>
      Effect.gen(function* () {
        const policyFor = yield* VmNetworkProxy.makeVmNetworkPolicy;
        const policy = yield* policyFor(ThreadId.make("thread-vm"));
        assert.deepEqual(policy.allowlist, ["registry.npmjs.org"]);
        // The project's credentials replace the environment's; one with no value sends nothing.
        assert.deepEqual(policy.credentials, [
          {
            host: "pypi.example.com",
            header: {
              name: "authorization",
              value: `Basic ${Buffer.from("__token__:pypi-AgEI").toString("base64")}`,
            },
          },
          { host: "*.example.org", header: { name: "authorization", value: "Bearer ghp_x" } },
          { host: "gitlab.example.com", header: { name: "PRIVATE-TOKEN", value: "glpat" } },
        ]);
        assert.deepEqual(yield* policy.providerCredential({ refresh: true }), {
          type: "oauth",
          accessToken: "instance-token-refreshed",
        });
        assert.deepEqual(policy.git, { workspaceRoot: "/repos/vm", branch: "t3/vm-thread" });
        assert.deepEqual(policy.setup, { projectId: project, script: "apt-get install -y jq" });
        assert.deepEqual(yield* policy.mcp(), {
          endpoint: "http://127.0.0.1:3773/mcp",
          authorization: "Bearer vm-token",
        });
        // Only a VM thread's credential leaves through the MCP route.
        assert.isUndefined(
          yield* (yield* policyFor(ThreadId.make("thread-host-credential"))).mcp(),
        );

        const unknown = yield* policyFor(ThreadId.make("thread-missing"));
        assert.deepEqual(unknown.allowlist, []);
        assert.deepEqual(unknown.credentials, []);
        assert.isUndefined(yield* unknown.providerCredential({ refresh: false }));
        assert.isUndefined(unknown.git);
        assert.isUndefined(unknown.setup);
        assert.isUndefined(yield* unknown.mcp());
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(McpProviderSessions.McpProviderSessions)({
              read: (threadId) =>
                Effect.succeed(
                  threadId === "thread-missing"
                    ? undefined
                    : ({
                        endpoint: "http://127.0.0.1:3773/mcp",
                        authorizationHeader:
                          threadId === "thread-vm" ? "Bearer vm-token" : "Bearer host-token",
                      } as McpProviderSessionConfig),
                ),
            }),
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed({
                  thread: {
                    threadId: ThreadId.make(
                      token === "vm-token" ? "thread-vm" : "thread-host-credential",
                    ),
                    vm: token === "vm-token",
                  },
                } as McpInvocationContext.McpThreadInvocationScope),
            }),
            ServerSettings.layerTest({
              vmNetworkAllowlist: ["environment.example"],
              vmNetworkCredentials: {
                "environment.example": { scheme: "bearer", value: "environment-token" },
              },
              projectSettingsOverrides: {
                [project]: {
                  vmNetworkAllowlist: ["registry.npmjs.org"],
                  vmSetupScript: "apt-get install -y jq",
                  vmNetworkCredentials: {
                    "pypi.example.com": { scheme: "basic", name: "__token__", value: "pypi-AgEI" },
                    "*.example.org": { scheme: "bearer", value: "ghp_x" },
                    "gitlab.example.com": {
                      scheme: "header",
                      name: "PRIVATE-TOKEN",
                      value: "glpat",
                    },
                    "missing.example.com": { scheme: "bearer", value: "", valueRedacted: true },
                  },
                },
                [otherProject]: { vmNetworkAllowlist: ["other.example"] },
              },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: (threadId) =>
                Effect.succeed(
                  threadId !== "thread-missing"
                    ? ({
                        projectId: project,
                        providerInstanceId: instance,
                        branch: "t3/vm-thread",
                      } as OrchestrationV2AppThread)
                    : null,
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: (projectId) =>
                Effect.succeed(
                  projectId === project
                    ? Option.some({ workspaceRoot: "/repos/vm" } as ProjectStore.ProjectRow)
                    : Option.none(),
                ),
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: (id) =>
                Effect.succeed(
                  id === instance
                    ? ({
                        vmApiCredential: ({ refresh }) =>
                          Effect.succeed({
                            type: "oauth",
                            accessToken: refresh ? "instance-token-refreshed" : "instance-token",
                          }),
                      } as ProviderInstance)
                    : undefined,
                ),
            }),
          ),
        ),
      ),
  );

  it.effect("replays only threads the server has on the replay instance", () =>
    Effect.gen(function* () {
      const answer = () => Effect.void;
      const replayFor = yield* VmNetworkProxy.makeReplayFor(answer);
      assert.strictEqual(yield* replayFor(ThreadId.make("thread-replay")), answer);
      assert.isUndefined(yield* replayFor(ThreadId.make("thread-vm")));
      assert.isUndefined(yield* replayFor(ThreadId.make("thread-missing")));
      assert.equal(yield* replayFor(ThreadId.make("thread-unreadable")), "unknown");
      // Without a dev URL no replay is loaded, whatever instance a thread names.
      assert.isUndefined(yield* loadVmReplay);
      const withoutReplay = yield* VmNetworkProxy.makeReplayFor(undefined);
      assert.isUndefined(yield* withoutReplay(ThreadId.make("thread-replay")));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfig.ServerConfig, {} as ServerConfig.ServerConfig["Service"]),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (threadId) =>
              threadId === "thread-unreadable"
                ? Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "locked" }),
                  )
                : Effect.succeed(
                    threadId === "thread-missing"
                      ? null
                      : ({
                          providerInstanceId:
                            threadId === "thread-replay" ? VM_REPLAY_INSTANCE_ID : instance,
                        } as OrchestrationV2AppThread),
                  ),
          }),
        ),
      ),
    ),
  );

  it.effect("writes one notice per run and hostname, and none outside a run", () =>
    Effect.gen(function* () {
      const written: Array<OrchestrationV2DomainEvent> = [];
      // Each blocked request names the thread's active run when it arrives.
      const activeRuns = new Map<string, string | null>();
      const requests: ReadonlyArray<readonly [string, string, string | null]> = [
        ["thread-a", "example.com", "run-a"],
        ["thread-a", "example.com", "run-a"],
        ["thread-a", "registry.npmjs.org", "run-a"],
        ["thread-a", "example.com", "run-a"],
        ["thread-b", "example.com", null],
        ["thread-c", "example.com", "run-c1"],
        ["thread-c", "example.com", "run-c1"],
        ["thread-c", "example.com", "run-c2"],
        // Its run finishes between the notice's read and its commit.
        ["thread-d", "example.com", "run-d"],
      ];
      yield* VmNetworkProxy.reportBlockedRequests(
        Stream.fromIterable(requests).pipe(
          Stream.rechunk(1),
          Stream.map(([threadId, hostname, runId]) => {
            activeRuns.set(threadId, runId);
            return blocked(threadId, hostname);
          }),
        ),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            Layer.mock(EventSink.EventSinkV2)({
              write: (input) =>
                Effect.gen(function* () {
                  if (input.events.some((event) => event.threadId === "thread-d")) {
                    activeRuns.set("thread-d", null);
                  }
                  if (input.onlyIf !== undefined && !(yield* input.onlyIf)) return [];
                  written.push(...input.events);
                  return [];
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => {
                const activeRunId = activeRuns.get(threadId) ?? null;
                return Effect.succeed({
                  activeRunId: activeRunId === null ? null : RunId.make(activeRunId),
                } as OrchestrationV2ThreadShell);
              },
            }),
          ),
        ),
      );

      const notices = written.map((event) => {
        assert.equal(event.type, "turn-item.updated");
        const item = event.type === "turn-item.updated" ? event.payload : undefined;
        assert.equal(item?.type, "system_notice");
        return item?.type === "system_notice"
          ? { thread: item.threadId, run: item.runId, item: item.id, ...item.networkBlocked }
          : undefined;
      });
      assert.deepEqual(
        notices.map((notice) => [notice?.thread, notice?.run, notice?.hostname]),
        [
          ["thread-a", "run-a", "example.com"],
          ["thread-a", "run-a", "registry.npmjs.org"],
          ["thread-c", "run-c1", "example.com"],
          ["thread-c", "run-c2", "example.com"],
        ],
      );
      // One stable item per (run, hostname), so a repeat after a restart updates it in place.
      assert.equal(new Set(notices.map((notice) => notice?.item)).size, 4);
    }),
  );
});
