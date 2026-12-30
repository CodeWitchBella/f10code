/// <reference types="vite-plus/client" />
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskError,
} from "@t3tools/contracts/scheduledTask";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import {
  ScheduledTaskService,
  type WebhookTriggerRequest,
  type WebhookTriggerResult,
} from "./ScheduledTaskService.ts";
import { WEBHOOK_MAX_BODY_BYTES } from "./webhookRoute.ts";
import * as WebhookRoute from "./webhookRoute.ts";
import { MAX_PATH_SEGMENT, webhookPath } from "./webhookPath.ts";
import gatewayRoute from "../../../../nix/f10-rtc-native/gateway/src/hooks/http1.rs?raw";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const makeWebhookRouteHarness = (
  trigger: (
    request: WebhookTriggerRequest,
  ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>,
) =>
  Effect.gen(function* () {
    const workflowDeliveries: Array<Parameters<Workflows.Workflows["Service"]["deliver"]>[0]> = [];
    const layerObservedScheduledTasks = Layer.effect(
      ScheduledTaskService,
      Effect.map(Effect.service(ScheduledTaskService), (real) =>
        ScheduledTaskService.of({
          ...real,
          triggerWebhook: trigger,
        }),
      ),
    ).pipe(Layer.provide(makeScheduledTaskServiceLayer()));

    const layerWorkflows = Layer.succeed(
      Workflows.Workflows,
      Workflows.Workflows.of({
        ...Workflows.off,
        deliver: (delivery) =>
          Effect.sync(() => {
            workflowDeliveries.push(delivery);
            return delivery.token === "tok" ? Option.some({ runId: "run-1" }) : Option.none();
          }).pipe(
            Effect.filterOrFail(
              () => delivery.token !== "busy",
              () => new Workflows.WorkflowHookBusyError({ hook: "push" }),
            ),
          ),
      }),
    );

    const routes = HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(layerObservedScheduledTasks),
      Layer.provide(Layer.mergeAll(layerWorkflows, ManagedPolicy.layerTest())),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { handler, workflowDeliveries };
  });

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => new Request(`http://env.local${path}`, { method: "POST", body, headers });

const HOOK = webhookPath("id", "tok");

describe("webhook route", () => {
  it("takes the same sizes as the gateway in front of it", () => {
    const limit = (name: string) =>
      new RegExp(`const ${name}: usize = ([\\d* ]+);`)
        .exec(gatewayRoute)?.[1]!
        .split("*")
        .reduce((product, factor) => product * Number(factor), 1);
    expect(limit("MAX_HOOK_ID")).toBe(MAX_PATH_SEGMENT);
    expect(limit("MAX_BODY")).toBe(WEBHOOK_MAX_BODY_BYTES);
  });

  it.effect("a workflow's hook starts a run and never reaches the scheduled tasks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let tasks = 0;
        const { handler, workflowDeliveries } = yield* makeWebhookRouteHarness(() => {
          tasks += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const send = (token: string) =>
          Effect.promise(() =>
            handler(
              post(`${webhookPath("wf-inbound.push", token)}?a=1`, "hello", { "X-Delivery": "d1" }),
            ),
          );
        const accepted = yield* send("tok");
        expect(accepted.status).toBe(202);
        expect(yield* Effect.promise(() => accepted.json())).toEqual({ runId: "run-1" });
        expect((yield* send("wrong")).status).toBe(404);
        const busy = yield* send("busy");
        expect([busy.status, busy.headers.get("retry-after")]).toEqual([429, "60"]);
        expect(yield* Effect.promise(() => busy.json())).toEqual({ error: "rate_limited" });
        expect(tasks).toBe(0);
        expect(workflowDeliveries[0]).toMatchObject({
          hookId: "wf-inbound.push",
          request: {
            method: "POST",
            query: "a=1",
            body: "hello",
            headers: { "x-delivery": "d1" },
          },
        });
      }),
    ),
  );

  it.effect("keeps a browser's session cookie out of the request a task reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const response = yield* Effect.promise(() =>
          handler(
            new Request(`http://env.local${HOOK}`, {
              headers: { Cookie: "t3_session=session-secret", "x-github-event": "push" },
            }),
          ),
        );
        expect(response.status).toBe(202);
        expect(received[0]?.headers).not.toHaveProperty("cookie");
        expect(received[0]?.headers["x-github-event"]).toBe("push");
      }),
    ),
  );

  it.effect("rejects oversized bodies and malformed paths before reaching the service", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const { handler } = yield* makeWebhookRouteHarness(() => {
          calls += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const big = new Uint8Array(WEBHOOK_MAX_BODY_BYTES + 1);
        expect((yield* Effect.promise(() => handler(post(HOOK, big)))).status).toBe(413);
        expect((yield* Effect.promise(() => handler(post("/api/hooks/aWQ", "{}")))).status).toBe(
          404,
        );
        expect((yield* Effect.promise(() => handler(post(`${HOOK}/extra`, "{}")))).status).toBe(
          404,
        );
        expect(
          (yield* Effect.promise(() => handler(post("/api/hooks/%E0/tok", "{}")))).status,
        ).toBe(404);
        // The id as it is, and two other spellings of the base64url one.
        for (const id of ["scheduled-task:id", "aWQ=", "aWR"]) {
          expect(
            (yield* Effect.promise(() => handler(post(`/api/hooks/${id}/tok`, "{}")))).status,
          ).toBe(404);
        }
        const chunked = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let sent = 0; sent <= WEBHOOK_MAX_BODY_BYTES; sent += 64 * 1024) {
              controller.enqueue(new Uint8Array(64 * 1024));
            }
            controller.close();
          },
        });
        const streamed = yield* Effect.promise(() =>
          handler(
            new Request(`http://env.local${HOOK}`, {
              method: "POST",
              body: chunked,
              // Node's fetch needs duplex for streamed bodies.
              duplex: "half",
            }),
          ),
        );
        expect(streamed.status).toBe(413);
        expect(calls).toBe(0);
      }),
    ),
  );
});
