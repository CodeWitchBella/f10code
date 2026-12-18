import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as DpopSigner from "../dpopSigner.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "./service.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCredential,
  DpopConnectionCredential,
} from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as ConnectionResolver from "../connection/resolver.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
};
const DESCRIPTOR = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  platform: {
    os: "linux",
    arch: "x64",
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
type RecordedResponse = Response | ((init: RequestInit) => Response | Promise<Response>);

function recordedFetch(responses: ReadonlyArray<RecordedResponse>, descriptor?: object) {
  const calls: Array<readonly [RequestInfo | URL, RequestInit]> = [];
  let responseIndex = 0;
  const fetchFn = ((input, init) => {
    calls.push([input, init ?? {}]);
    if (descriptor !== undefined && String(input).endsWith("/.well-known/t3/environment")) {
      return Promise.resolve(Response.json(descriptor));
    }
    const response = responses[responseIndex++];
    return response === undefined
      ? Promise.reject(new Error(`Unexpected fetch call to ${String(input)}`))
      : Promise.resolve(typeof response === "function" ? response(init ?? {}) : response);
  }) satisfies typeof fetch;
  return { calls, fetchFn };
}

const websocketTicket = (ticket: string) =>
  Response.json({
    ticket,
    expiresAt: "2026-06-06T01:00:00.000Z",
  });

const accessToken = (token: string, scope = AuthStandardClientScopes.join(" ")) =>
  Response.json({
    access_token: token,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "DPoP",
    expires_in: 3_600,
    scope,
  });

const makeHarness = Effect.fn("TestRemoteAuthorization.makeHarness")(function* (input: {
  readonly responses: ReadonlyArray<RecordedResponse>;
  /** Answers every descriptor read, so one that runs beside a ticket does not shift `responses`. */
  readonly descriptor?: object;
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly directWebSocketHeaders?: boolean;
}) {
  const thumbprint = yield* Ref.make("thumbprint-1");
  const proofInputs = yield* Ref.make<
    ReadonlyArray<{
      readonly method: string;
      readonly url: string;
      readonly accessToken?: string;
    }>
  >([]);
  const fetch = recordedFetch(input.responses, input.descriptor);

  const signer = DpopSigner.DpopSigner.of({
    thumbprint: Ref.get(thumbprint),
    createProof: (proofInput) =>
      Ref.update(proofInputs, (current) => [...current, proofInput]).pipe(
        Effect.as(`proof:${proofInput.url}`),
      ),
  });
  const authLayer =
    input.directWebSocketHeaders === true
      ? RemoteEnvironmentAuthorization.layerWithOptions({ directWebSocketHeaders: true })
      : RemoteEnvironmentAuthorization.layer;
  const layer = authLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RpcHttp.layerRemoteHttpClient(fetch.fetchFn),
        Layer.succeed(DpopSigner.DpopSigner, signer),
        ConnectionCredentialStore.layerMemory(input.credentials),
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: {
              label: "T3 Code Test",
              deviceType: "mobile",
              os: "test",
            },
          }),
        ),
      ),
    ),
  );
  return {
    layer,
    proofInputs,
    fetch,
    thumbprint,
  };
});

const prepareDirectBearer = Effect.fn("TestRemoteAuthorization.prepareDirectBearer")(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  times: number,
) {
  const target = new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: DESCRIPTOR.label,
    connectionId: "direct-1",
  });
  const entry = {
    target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: target.connectionId,
        environmentId: ENVIRONMENT_ID,
        label: target.label,
        httpBaseUrl: ENDPOINT.httpBaseUrl,
        wsBaseUrl: ENDPOINT.wsBaseUrl,
      }),
    ),
    enabled: true,
  };
  const unused = () => Effect.die("unused");
  const layer = ConnectionResolver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, {
          get: unused,
          put: unused,
          remove: unused,
          update: unused,
        }),
        Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, {
          get: () => Effect.succeedSome(new BearerConnectionCredential({ token: "bearer-token" })),
          put: unused,
          remove: unused,
        }),
        Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
          bearerToken: Effect.succeedNone,
        }),
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
          provision: unused,
          prepare: unused,
          disconnect: unused,
        }),
      ),
    ),
  );
  const resolver = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layer));
  return yield* Effect.forEach(Array.from({ length: times }), () =>
    resolver.prepare(entry).pipe(Effect.result),
  );
});

describe("RemoteEnvironmentAuthorization", () => {
  it.effect.each([
    { label: "mints a WebSocket ticket by default", directWebSocketHeaders: false },
    {
      label: "sends Bearer headers when directWebSocketHeaders is enabled",
      directWebSocketHeaders: true,
    },
  ])("prepares a cold direct bearer connection ($label)", ({ directWebSocketHeaders }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json({
            ...DESCRIPTOR,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          }),
          ...(directWebSocketHeaders ? [] : [websocketTicket("cold-ticket")]),
        ],
        ...(directWebSocketHeaders ? { directWebSocketHeaders: true } : {}),
      });

      const [prepared] = yield* prepareDirectBearer(harness, 1);

      expect(prepared).toMatchObject({
        _tag: "Success",
        success: directWebSocketHeaders
          ? {
              socketUrl: expect.stringContaining(`${ENDPOINT.wsBaseUrl}/ws?`),
              socketHeaders: { authorization: "Bearer bearer-token" },
            }
          : { socketUrl: expect.stringContaining("wsTicket=cold-ticket") },
      });
      if (directWebSocketHeaders && prepared?._tag === "Success") {
        expect(prepared.success.socketUrl).not.toContain("wsTicket=");
      }
      expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
        directWebSocketHeaders
          ? ["/.well-known/t3/environment"]
          : ["/.well-known/t3/environment", "/api/auth/websocket-ticket/rpc"],
      );
    }),
  );

  it.effect("renews an expired direct DPoP token with the host and keeps the renewal", () =>
    Effect.gen(function* () {
      const renewal = (init: RequestInit) => {
        const fields = new URLSearchParams(
          init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body),
        );
        expect(fields.get("subject_token")).toBe("expired-direct-token");
        expect(fields.get("subject_token_type")).toBe(
          "urn:ietf:params:oauth:token-type:access_token",
        );
        return accessToken("renewed-direct-token");
      };
      const harness = yield* makeHarness({
        responses: [renewal, websocketTicket("direct-ticket")],
        descriptor: DESCRIPTOR,
        credentials: [
          [
            "direct-1",
            new DpopConnectionCredential({
              accessToken: "expired-direct-token",
              expiresAtEpochMs: 0,
            }),
          ],
        ],
      });

      const [authorized, stored] = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
        const authorized = yield* remote.authorizeDirectDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
          connectionId: "direct-1",
          httpBaseUrl: ENDPOINT.httpBaseUrl,
          wsBaseUrl: ENDPOINT.wsBaseUrl,
        });
        return [authorized, yield* credentials.get("direct-1")] as const;
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=direct-ticket");
      expect(authorized.httpAuthorization).toMatchObject({
        _tag: "Dpop",
        accessToken: "renewed-direct-token",
        directConnection: { connectionId: "direct-1", httpBaseUrl: ENDPOINT.httpBaseUrl },
      });
      expect(Option.getOrThrow(stored)).toMatchObject({
        _tag: "DpopConnectionCredential",
        accessToken: "renewed-direct-token",
      });
      expect((yield* Ref.get(harness.proofInputs)).map((proof) => proof.url)).toEqual([
        `${ENDPOINT.httpBaseUrl}/oauth/token`,
        `${ENDPOINT.httpBaseUrl}/api/auth/websocket-ticket/rpc`,
        `${ENDPOINT.httpBaseUrl}/ws`,
      ]);
    }),
  );

  it.effect.each([
    {
      label: "DPoP key mismatch",
      body: {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        dpopFailureReason: "key_mismatch",
        traceId: "trace-key-mismatch",
      },
      expectedCause: "dpop_proof_rejected",
    },
    {
      label: "revoked session",
      body: {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "session_revoked",
        traceId: "trace-revoked",
      },
      expectedCause: "session_revoked",
    },
    {
      label: "missing credential",
      body: {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "missing_credential",
        traceId: "trace-missing",
      },
      expectedCause: "missing_credential",
    },
  ] as const)(
    "authorizeDirectDpop preserves structured diagnosis without retrying /oauth/token on $label",
    ({ body, expectedCause }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          responses: [Response.json(body, { status: 401 })],
          descriptor: DESCRIPTOR,
          credentials: [
            [
              "direct-1",
              new DpopConnectionCredential({
                accessToken: "active-direct-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              }),
            ],
          ],
        });

        const error = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            connectionId: "direct-1",
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
          });
        }).pipe(Effect.provide(harness.layer), Effect.flip);

        expect(error).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
          failureCause: expectedCause,
          traceId: body.traceId,
        });
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
  );

  it.effect(
    "authorizeDirectDpop still retries /oauth/token once when a valid-looking token is rejected as expired",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          responses: [
            Response.json(
              {
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_credential",
                credentialFailureReason: "session_expired",
                traceId: "trace-expired",
              },
              { status: 401 },
            ),
            accessToken("renewed-after-clock-jump"),
            websocketTicket("renewed-ticket"),
          ],
          descriptor: DESCRIPTOR,
          credentials: [
            [
              "direct-1",
              new DpopConnectionCredential({
                accessToken: "stale-direct-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              }),
            ],
          ],
        });

        const authorized = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            connectionId: "direct-1",
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(authorized.socketUrl).toContain("wsTicket=renewed-ticket");
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
          "/oauth/token",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
  );

  it.effect("reuses a matching descriptor a check just read, once, while fresh", () =>
    Effect.gen(function* () {
      const descriptor = {
        ...DESCRIPTOR,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      } as ExecutionEnvironmentDescriptor;
      const harness = yield* makeHarness({
        responses: [
          websocketTicket("reused"),
          ...Array.from({ length: 4 }, () => [
            Response.json(descriptor),
            websocketTicket("fresh"),
          ]).flat(),
          websocketTicket("reused over plain HTTP"),
          Response.json(descriptor),
          websocketTicket("fresh"),
        ],
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorizeAt = (httpBaseUrl: string) =>
          remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
            bearerToken: "bearer-token",
            connectionMethod: "direct",
          });
        const authorize = authorizeAt(ENDPOINT.httpBaseUrl);
        const remember = (value: Option.Option<ExecutionEnvironmentDescriptor>) =>
          remote.rememberCheckedDescriptor(ENDPOINT.httpBaseUrl, value, true);

        yield* remember(Option.some(descriptor));
        yield* authorize;
        // Used once.
        yield* authorize;
        // Stale.
        yield* remember(Option.some(descriptor));
        yield* TestClock.adjust("6 seconds");
        yield* authorize;
        // A mismatch reads again, so a host back on the right environment is not blocked.
        yield* remember(Option.some({ ...descriptor, environmentId: "other" as never }));
        yield* authorize;
        // A failed check drops an older match.
        yield* remember(Option.some(descriptor));
        yield* remember(Option.none());
        yield* authorize;
        // Plain HTTP is no reason to read again where the address keeps its host.
        yield* remote.rememberCheckedDescriptor(
          "http://127.0.0.1:3773",
          Option.some(descriptor),
          true,
        );
        yield* authorizeAt("http://127.0.0.1:3773");
        // After a network change, a plain LAN address can belong to another machine.
        yield* remote.rememberCheckedDescriptor(
          "http://192.168.1.2:3773",
          Option.some(descriptor),
          false,
        );
        yield* authorizeAt("http://192.168.1.2:3773");
      }).pipe(Effect.provide(harness.layer));

      expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/api/auth/websocket-ticket/rpc",
        ...Array.from({ length: 4 }, () => [
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]).flat(),
        "/api/auth/websocket-ticket/rpc",
        "/.well-known/t3/environment",
        "/api/auth/websocket-ticket/rpc",
      ]);
    }),
  );

  it.effect("blocks a warm direct bearer prepare when the environment changes identity", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json({
            ...DESCRIPTOR,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          }),
          websocketTicket("first-ticket"),
          Response.json({
            ...DESCRIPTOR,
            environmentId: "another-environment",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          }),
        ],
      });

      const [first, second] = yield* prepareDirectBearer(harness, 2);

      expect(first?._tag).toBe("Success");
      expect(second).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
      });
      expect(
        harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/api/auth/websocket-ticket/rpc"),
        ),
      ).toHaveLength(1);
    }),
  );

  it.effect("gives up on a silent loopback or LAN address sooner than on a remote one", () =>
    Effect.gen(function* () {
      const silent = () => new Promise<Response>(() => {});
      const harness = yield* makeHarness({ responses: [silent, silent, silent] });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorizeAt = (httpBaseUrl: string, connectionMethod: "direct" | "ssh" = "direct") =>
          remote
            .authorizeBearer({
              expectedEnvironmentId: ENVIRONMENT_ID,
              httpBaseUrl,
              wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
              bearerToken: "bearer-token",
              connectionMethod,
            })
            .pipe(Effect.flip, Effect.forkChild);
        const lan = yield* authorizeAt("http://192.168.1.2:3773");
        const tailnet = yield* authorizeAt("http://100.101.102.103:3773");
        // An SSH forward listens on loopback but reaches a remote host.
        const forwarded = yield* authorizeAt("http://127.0.0.1:4010", "ssh");

        yield* TestClock.adjust("3 seconds");
        expect(lan.pollUnsafe()).toBeDefined();
        expect(tailnet.pollUnsafe()).toBeUndefined();
        expect(forwarded.pollUnsafe()).toBeUndefined();
        expect(yield* Fiber.join(lan)).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "timeout",
        });

        yield* TestClock.adjust("7 seconds");
        expect(tailnet.pollUnsafe()).toBeDefined();
        expect(forwarded.pollUnsafe()).toBeDefined();
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps renewing a direct socket after a failed renewal past token expiry", () =>
    Effect.gen(function* () {
      let markLoopRenewal = () => {};
      const loopRenewed = new Promise<void>((resolve) => (markLoopRenewal = resolve));
      const connection = { connectionId: "direct-1", httpBaseUrl: ENDPOINT.httpBaseUrl };
      const harness = yield* makeHarness({
        responses: [
          () => Promise.reject(new TypeError("network down")),
          () => {
            markLoopRenewal();
            return accessToken("renewed-direct-token");
          },
        ],
        credentials: [
          [
            "direct-1",
            new DpopConnectionCredential({ accessToken: "direct-token", expiresAtEpochMs: 1_000 }),
          ],
        ],
      });

      const renewed = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ENVIRONMENT_ID,
            expiresAtEpochMs: 1_000,
            directConnection: connection,
          })
          .pipe(Effect.forkScoped);
        // The first try, at 5 s, is already past the token's expiry and fails.
        yield* TestClock.adjust(5_000);
        // The host keeps a direct socket for its session's window, so the loop tries again.
        yield* TestClock.adjust(60_000);
        yield* Effect.promise(() => loopRenewed);
        // Waits behind the loop's renewal and reads what it stored, with no request of its own.
        return yield* remote.authorizeDirectDpopHttp(connection);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));

      expect(renewed.accessToken).toBe("renewed-direct-token");
    }),
  );
});
