import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";

import type * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";

/**
 * The `/ws` RPC route without its HTTP binding. The HTTP route authenticates the upgrade; an RTC
 * data channel hands over the session its signed offer resolved to. Everything after
 * authentication (scopes, ack window, connected state, ending on revocation) is shared.
 */
export class WsRpcRoute extends Context.Service<
  WsRpcRoute,
  {
    /** Runs until the socket behind `request.upgrade` closes or the session is invalidated. */
    readonly serve: (
      request: HttpServerRequest.HttpServerRequest,
      authenticate: Effect.Effect<
        EnvironmentAuth.AuthenticatedSession,
        EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError
      >,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope>;
  }
>()("t3/wsRpcRoute") {}
