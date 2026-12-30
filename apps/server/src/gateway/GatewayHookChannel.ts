// Serves one webhook delivery on a `hook` channel through the server's own router. The gateway
// (nix/f10-rtc-native/gateway/src/hooks) matched the one public route on its raw bytes; there is
// no session, and the route itself checks the token and signature. Both ways: one text head, then
// the body as binary, and Node's CLOSE ends the answer.
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { WEBHOOK_MAX_BODY_BYTES } from "../scheduledTasks/webhookRoute.ts";
import { WEBHOOK_SEGMENT, WEBHOOK_ROUTE_PREFIX } from "../scheduledTasks/webhookPath.ts";

/** Never a loopback name: hostname checks must not treat a delivery as local. */
const HOOKS_ORIGIN = "http://hooks.invalid";

/** Checked again here: past this line the whole router is in reach, without a session. */
const HOOK_PATH = new RegExp(`^${WEBHOOK_ROUTE_PREFIX}/${WEBHOOK_SEGMENT}/${WEBHOOK_SEGMENT}$`);

const Head = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.Literals(["GET", "POST", "PUT", "PATCH"]),
    path: Schema.String.check(Schema.isPattern(HOOK_PATH)),
    query: Schema.String,
    headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    bodyBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: WEBHOOK_MAX_BODY_BYTES })),
  }),
);
const decodeHead = Schema.decodeUnknownOption(Head);

const encodeAnswerHead = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Int,
      headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    }),
  ),
);

/**
 * Serves a delivery and closes the channel. `GatewayServe` provides it, where the router is;
 * without one the channel is refused.
 */
export class GatewayHookChannel extends Context.Reference<{
  readonly serve: (channel: DataChannelLike) => Effect.Effect<void, never, Scope.Scope>;
}>("t3/gateway/GatewayHookChannel", {
  defaultValue: () => ({ serve: (channel) => Effect.sync(() => channel.close()) }),
}) {}

/** The delivery as the router reads it, or undefined for anything the gateway must never send. */
const readRequest = Effect.fnUntraced(function* (messages: Queue.Dequeue<string | Uint8Array>) {
  const head = Option.getOrUndefined(decodeHead(yield* Queue.take(messages)));
  if (head === undefined) return undefined;
  const body = new Uint8Array(head.bodyBytes);
  for (let read = 0; read < body.byteLength;) {
    const part = yield* Queue.take(messages);
    if (typeof part === "string" || part.byteLength > body.byteLength - read) return undefined;
    body.set(part, read);
    read += part.byteLength;
  }
  return yield* Effect.try({
    try: () => {
      const headers = new Headers(head.headers.map(([name, value]) => [name, value]));
      headers.set("host", new URL(HOOKS_ORIGIN).host);
      // The gateway passes the answer's body on without a content-encoding.
      headers.delete("accept-encoding");
      return new Request(
        `${HOOKS_ORIGIN}${head.path}${head.query === "" ? "" : `?${head.query}`}`,
        { method: head.method, headers, ...(head.method === "GET" ? {} : { body }) },
      );
    },
    catch: () => "invalid_request" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));
});

/** Created where the routes are; the router is read on the first delivery, once all registered. */
export const make = Effect.gen(function* () {
  const router = yield* HttpRouter.HttpRouter;
  const routeContext = yield* Effect.context<never>();
  let app: ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> | undefined;

  const serve = Effect.fn("GatewayHookChannel.serve")(function* (channel: DataChannelLike) {
    const messages = yield* Queue.unbounded<string | Uint8Array>();
    const closed = Effect.callback<void>((resume) => {
      channel.addEventListener("close", () => resume(Effect.void));
      if (channel.readyState === "closed") resume(Effect.void);
    });
    channel.addEventListener("message", (event: unknown) => {
      const { data } = event as { readonly data: string | ArrayBuffer };
      Queue.offerUnsafe(messages, typeof data === "string" ? data : new Uint8Array(data));
    });
    const handle = Effect.gen(function* () {
      const request = yield* readRequest(messages);
      if (request === undefined) {
        return yield* Effect.logWarning("The gateway sent a webhook delivery Node can't read");
      }
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The router's own type; toHandled turns every failure into a response.
      app ??= router.asHttpEffect();
      const handled: Effect.Effect<void> = HttpEffect.toHandled(app, (_, response) =>
        Effect.promise(async () => {
          const answer = HttpServerResponse.toWeb(response);
          const body = new Uint8Array(await answer.arrayBuffer());
          if (channel.readyState !== "open") return;
          channel.send(encodeAnswerHead({ status: answer.status, headers: [...answer.headers] }));
          if (body.byteLength > 0) channel.send(body);
        }),
      ).pipe(
        Effect.provideContext(
          Context.add(
            routeContext,
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
        ),
      );
      yield* handled;
    });
    // The gateway closes a delivery it stopped waiting for, as a sender hanging up would.
    yield* Effect.raceFirst(handle, closed);
  });

  return GatewayHookChannel.of({ serve });
});
