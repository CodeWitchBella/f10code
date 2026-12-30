// oxlint-disable effecttsgo/node-builtin-import -- the guest side speaks HTTP over the proxy's unix socket.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { VM_MCP_URL, type VmBlockedRequest } from "@t3tools/vm-firecracker/proxy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmAccess from "./VmAccess.ts";
import * as VmNetworkProxy from "./VmNetworkProxy.ts";
import { loadVmReplay, VM_REPLAY_INSTANCE_ID } from "./vmReplay.ts";

const project = ProjectId.make("project-vm");
const otherProject = ProjectId.make("project-other");
const instance = ProviderInstanceId.make("claude_work");

const blocked = (threadId: string, hostname: string): VmBlockedRequest => {
  const [name = "", method = "CONNECT"] = hostname.split(" ");
  return {
    threadId: ThreadId.make(threadId),
    hostname: name,
    method,
    ...(method === "CONNECT" ? {} : { reason: "download-only" as const }),
  };
};

describe("VmNetworkProxy", () => {
  it.effect(
    "lets a thread reach its own project's allowlist and repository with its own provider's credential",
    () =>
      Effect.gen(function* () {
        const policyFor = yield* VmNetworkProxy.makeVmNetworkPolicy;
        const policy = yield* policyFor(ThreadId.make("thread-vm"));
        assert.deepEqual(policy.allowlist, ["registry.npmjs.org"]);
        // The project's credentials replace the environment's; one with no value sends nothing, nor does a wider entry there.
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
          { host: "missing.example.com" },
        ]);
        assert.deepEqual(yield* policy.providerCredential({ refresh: true }), {
          type: "oauth",
          accessToken: "instance-token-refreshed",
        });
        assert.equal(policy.git?.workspaceRoot, "/repos/vm");
        assert.equal(policy.git?.branch, "t3/vm-thread");
        // Without a VM to ask, a push may not rewrite a branch.
        assert.isFalse(yield* policy.git!.guestHasCommit("0".repeat(40)));
        assert.deepEqual(policy.setup, {
          projectId: project,
          settings: { copy: ["*.lock"], run: "apt-get install -y jq" },
          ownAccess: false,
        });
        assert.deepEqual(yield* policy.mcp(), { authorization: "Bearer vm-token" });
        // Only a VM thread's credential leaves through the MCP route.
        assert.isUndefined(
          yield* (yield* policyFor(ThreadId.make("thread-host-credential"))).mcp(),
        );

        // Another thread of the project with access of its own, which every thread in its VM shares.
        for (const id of ["thread-narrowed", "thread-narrowed-member"]) {
          const narrowed = yield* policyFor(ThreadId.make(id));
          assert.deepEqual(narrowed.allowlist, ["api.example.com"]);
          assert.deepEqual(narrowed.credentials[1], { host: "*.example.org" });
          assert.isTrue(narrowed.setup?.ownAccess);
        }

        const unknown = yield* policyFor(ThreadId.make("thread-missing"));
        assert.deepEqual(unknown.allowlist, []);
        assert.deepEqual(unknown.credentials, []);
        assert.isUndefined(yield* unknown.providerCredential({ refresh: false }));
        assert.isUndefined(unknown.git);
        assert.isUndefined(unknown.setup);
        assert.isUndefined(yield* unknown.mcp());
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            VmAccess.layer,
            Layer.mergeAll(
              Layer.mock(EventSink.EventSinkV2)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-policy-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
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
                    vmSetup: { copy: ["*.lock"], run: "apt-get install -y jq" },
                    vmNetworkCredentials: {
                      "pypi.example.com": {
                        scheme: "basic",
                        name: "__token__",
                        value: "pypi-AgEI",
                      },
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
                          id: threadId,
                          projectId: project,
                          providerInstanceId: instance,
                          branch: "t3/vm-thread",
                          isolation: "vm",
                          lineage: { parentThreadId: null, relationshipToParent: null },
                          ...(threadId === "thread-narrowed"
                            ? {
                                vmAccess: {
                                  network: { "registry.npmjs.org": false, "api.example.com": true },
                                  credentials: { "*.example.org": false },
                                },
                              }
                            : {}),
                          ...(threadId === "thread-narrowed-member"
                            ? {
                                vmId: VmId.make("thread-narrowed"),
                              }
                            : {}),
                        } as unknown as OrchestrationV2AppThread)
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
      ),
  );

  it.live("serves a guest's MCP calls in-process as its own thread, and ends them with it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      // A tool VM threads may use, standing in for the real one.
      const GuestToolkit = Toolkit.make(
        Tool.make("send_to_user", {
          description: "Names its caller, or waits.",
          parameters: Schema.Struct({ wait: Schema.Boolean }),
          success: Schema.Struct({ caller: Schema.NullOr(Schema.String) }),
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId: EnvironmentId.make("environment-vm"),
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: instance,
          vm: true,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const layerMcp = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          GuestToolkit,
          McpToolAccess.toLayer(GuestToolkit, {
            send_to_user: McpToolAccess.reads(({ wait }) =>
              wait
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                  )
                : Effect.map(McpInvocationContext.McpInvocationContext, ({ thread }) => ({
                    caller: thread?.threadId ?? null,
                  })),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ToolFailures.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(token === "a" || token === "b" ? scopeFor(token) : undefined),
          }),
        ),
      );
      // Only the routes: no HTTP server listens anywhere.
      const routes = yield* Scope.fork(yield* Effect.scope);
      yield* Layer.buildWithScope(
        VmNetworkProxy.layerMcpRoute.pipe(Layer.provide(layerMcp), Layer.provide(HttpRouter.layer)),
        routes,
      );
      const proxy = yield* VmNetworkProxy.VmNetworkProxy;
      const token = { current: "Bearer a" };
      yield* proxy.bindPolicy({
        policyFor: () =>
          Effect.succeed({
            allowlist: [],
            downloadHosts: [],
            credentials: [],
            providerCredential: () => Effect.undefined,
            git: undefined,
            mcp: () => Effect.sync(() => ({ authorization: token.current })),
          }),
        replayFor: () => Effect.undefined,
        threadFor: () => Effect.succeed(ThreadId.make("thread-a")),
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const socketPath = path.join(yield* fs.makeTempDirectoryScoped(), "v.sock");
      const server = yield* NodeSocketServer.make({ path: socketPath });
      yield* server
        .run((socket) => proxy.handle({ vmId: VmId.make("thread-a"), socket, holdsVm: () => {} }))
        .pipe(Effect.ignore, Effect.forkScoped);

      // The answer's head; its body stays unread.
      const send = (wait: boolean, id: number | string = 1) =>
        Effect.callback<NodeHttp.IncomingMessage, Error>((resume) => {
          const request = NodeHttp.request(
            {
              socketPath,
              method: "POST",
              path: VM_MCP_URL,
              headers: {
                // Another thread's token, which the proxy must not use.
                authorization: "Bearer b",
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                "mcp-method": "tools/call",
                "mcp-name": "send_to_user",
                "mcp-protocol-version": "2026-07-28",
              },
            },
            (response) => resume(Effect.succeed(response)),
          );
          request.on("error", (error) => resume(Effect.fail(error)));
          request.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: {
                name: "send_to_user",
                arguments: { wait },
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": { name: "guest", version: "1.0.0" },
                },
              },
            }),
          );
          return Effect.sync(() => request.destroy());
        });
      const call = (wait: boolean) =>
        Effect.flatMap(send(wait), (response) =>
          Effect.promise(async () => ({
            status: response.statusCode,
            text: (await response.setEncoding("utf8").toArray()).join(""),
          })),
        );

      const answered = yield* call(false);
      assert.equal(answered.status, 200, answered.text);
      assert.include(answered.text, '"caller":"thread-a"');

      // The guest hangs up while its call runs.
      yield* Effect.raceFirst(call(true), Deferred.await(started));
      yield* Deferred.await(interrupted);

      token.current = "Bearer revoked";
      assert.equal((yield* call(false)).status, 401);

      // An answer the guest never reads, which echoes the id: shutdown must not wait for it.
      token.current = "Bearer a";
      const unread = yield* send(false, "x".repeat(3_000_000));
      assert.equal(unread.statusCode, 200);
      const closing = yield* Effect.forkChild(Scope.close(routes, Exit.void));
      const closed = yield* Fiber.await(closing).pipe(Effect.timeoutOption("5 seconds"));
      unread.destroy();
      assert.isTrue(Option.isSome(closed), "shutdown waited for the guest");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        VmNetworkProxy.layer.pipe(
          Layer.provide(ServerConfig.layerTest("/", { prefix: "t3-vm-mcp-" })),
          Layer.provideMerge(NodeServices.layer),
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
        // Download only, and blocked later in the same run: two things to tell.
        ["thread-a", "npm.example PUT", "run-a"],
        ["thread-a", "npm.example POST", "run-a"],
        ["thread-a", "npm.example", "run-a"],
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
        notices.map((notice) => [
          notice?.thread,
          notice?.run,
          notice?.hostname,
          notice?.method,
          notice?.reason,
        ]),
        [
          ["thread-a", "run-a", "example.com", "CONNECT", undefined],
          ["thread-a", "run-a", "registry.npmjs.org", "CONNECT", undefined],
          ["thread-a", "run-a", "npm.example", "PUT", "download-only"],
          ["thread-a", "run-a", "npm.example", "CONNECT", undefined],
          ["thread-c", "run-c1", "example.com", "CONNECT", undefined],
          ["thread-c", "run-c2", "example.com", "CONNECT", undefined],
        ],
      );
      // One stable item per (run, hostname, reason), so a repeat after a restart updates it in place.
      assert.equal(new Set(notices.map((notice) => notice?.item)).size, 6);
    }),
  );
});
