import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcServer from "effect/rpc/RpcServer";

import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import type * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GatewayLink from "./gateway/GatewayLink.ts";
import { identity as gatewayIdentity, makeFakeGateway } from "./gateway/GatewayLink.testkit.ts";
import * as GatewayServe from "./gateway/GatewayServe.ts";
import { T_CLOSE, T_DATA_TEXT } from "./gateway/linkFrames.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as Ws from "./ws.ts";

const testRpcs = [
  WS_METHODS.authRevokeClient,
  WS_METHODS.sourceControlCloneRepository,
  WS_METHODS.scheduledTasksSubscribe,
] as const;
type RpcTag = keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES;
const TestRpcGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<RpcTag, (typeof testRpcs)[number]> =>
      !(testRpcs as ReadonlyArray<string>).includes(tag),
  ),
);

const base = ServerEnvironment.layerIdentity.pipe(
  Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-gateway-test-" })),
);
const services = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SessionStore.layer, PairingGrantStore.layer)),
  Layer.merge(
    AnalyticsService.layer.pipe(
      Layer.provide(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Test",
          limits: { telemetry: false },
        }),
      ),
      Layer.provide(FetchHttpClient.layer),
    ),
  ),
  Layer.provideMerge(base),
);

it.live("a gateway rpc channel runs /ws with its identity's scopes until revoked", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeGateway;
    const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
    const route = Ws.makeWsRoute(({ middleware, session }) =>
      RpcServer.make(TestRpcGroup, Ws.WS_RPC_SERVER_OPTIONS).pipe(
        Effect.provide(
          Layer.merge(
            middleware,
            TestRpcGroup.toLayer(
              Effect.map(GatewayLink.GatewayLink, (gatewayLink) => ({
                [WS_METHODS.authRevokeClient]: () => Effect.die("ran without access:write"),
                [WS_METHODS.sourceControlCloneRepository]: () =>
                  Effect.die("cloned into a folder that starts programs"),
                [WS_METHODS.scheduledTasksSubscribe]: () =>
                  Ws.subscribeScheduledTasks({
                    scheduledTasks,
                    gatewayLink,
                    scopes: session.scopes,
                  }),
              })),
            ),
          ),
        ),
      ),
    );
    const context = yield* Layer.build(
      HttpRouter.serve(route.pipe(GatewayServe.overRoutes), { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provide(
          GatewayLink.layerSocket(fake.node, { packaged: false, onEnd: () => Effect.void }),
        ),
      ),
    );
    fake.hello();
    fake.status({
      remote: "off",
      fence: "none",
      warnings: [],
      webhooks: { url: "http://192.168.1.20:8787", public: false },
    });
    fake.open(1, {
      peer: 1,
      kind: "rpc",
      identity: gatewayIdentity(
        "phone",
        [AuthOrchestrationReadScope, AuthSourceControlWriteScope],
        Date.UTC(2100, 0, 1),
      ),
      query: `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
    });
    const reply = Effect.fn("reply")(function* (requestId: string) {
      while (true) {
        const text = new TextDecoder().decode((yield* fake.next(T_DATA_TEXT)).payload);
        if (text.includes(`"requestId":"${requestId}"`)) return text;
      }
    });
    const request = (id: string, tag: string, payload: unknown) =>
      fake.data(1, JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));

    // Needs access:write, which the identity doesn't hold.
    request("1", WS_METHODS.authRevokeClient, { sessionId: "laptop" });
    assert.include(yield* reply("1"), "EnvironmentAuthorizationError");
    // Its method's scope isn't enough for a folder other programs start things from.
    request("2", WS_METHODS.sourceControlCloneRepository, {
      remoteUrl: "https://example.invalid/repo.git",
      destinationPath: "~/.config/autostart",
    });
    assert.include(yield* reply("2"), '"requiredPermission":"providers:manage"');
    // Needs orchestration:read, which it holds. Without orchestration:operate it learns that
    // webhooks are on, not where.
    request("3", WS_METHODS.scheduledTasksSubscribe, {});
    assert.include(yield* reply("3"), '"webhookAddress":"hidden"');

    // On a listener, a request that looks the same is nobody's.
    const { address } = Context.get(context, HttpServer.HttpServer);
    const forged = new WebSocket(
      `${HttpServer.formatAddress(address).replace(/^http/, "ws")}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
      { headers: { host: "rtc.invalid" } },
    );
    assert.strictEqual(
      yield* Effect.callback<number | undefined>((resume) => {
        forged.once("unexpected-response", (request, response) => {
          request.destroy();
          resume(Effect.succeed(response.statusCode));
        });
        forged.once("open", () => {
          forged.terminate();
          resume(Effect.succeed(101));
        });
        forged.on("error", () => {});
      }),
      401,
    );

    fake.revoked("phone");
    assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);
  }).pipe(Effect.provide(services)),
);
