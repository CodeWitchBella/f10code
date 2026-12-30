// Serves the gateway's channels through the server's own router, never a loopback hop: that would
// make every device look local.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { RtcHttpChannel } from "../rtc/RtcHttpChannel.ts";
import * as RtcHttpServer from "../rtc/RtcHttpServer.ts";
import * as GatewayHookChannel from "./GatewayHookChannel.ts";
import * as GatewayLink from "./GatewayLink.ts";

/** Runs "rpc" channels through `/ws`. The router is read on the first one, once all registered. */
const makeServeRpc = Effect.gen(function* () {
  const router = yield* HttpRouter.HttpRouter;
  const routeContext = yield* Effect.context<never>();
  let app: ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> | undefined;
  const serveRpc: GatewayLink.ServeRpc = (request) =>
    Effect.suspend(() => {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The router's own type; any failure becomes a defect, which the link logs.
      app ??= router.asHttpEffect();
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- As above.
      return app.pipe(
        Effect.orDie,
        Effect.asVoid,
        // Inside the context, whose own scope is the layer's: the socket ends with this connection.
        Effect.scoped,
        Effect.provideContext(
          Context.add(routeContext, HttpServerRequest.HttpServerRequest, request),
        ),
      );
    });
  return serveRpc;
});

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const link = yield* GatewayLink.GatewayLink;
    const serveRpc = yield* makeServeRpc;
    const httpChannel = yield* RtcHttpServer.make;
    const hookChannel = yield* GatewayHookChannel.make;
    yield* Effect.forkScoped(
      link
        .run(serveRpc)
        .pipe(
          Effect.provideService(RtcHttpChannel, httpChannel),
          Effect.provideService(GatewayHookChannel.GatewayHookChannel, hookChannel),
        ),
    );
  }),
);

/** Starts the link once `routes` are registered: a channel that opened earlier would find none. */
export const overRoutes = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  layer.pipe(Layer.provideMerge(routes));
