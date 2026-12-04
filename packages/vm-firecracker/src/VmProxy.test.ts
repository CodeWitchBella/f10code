// @effect-diagnostics nodeBuiltinImport:off - the CONNECT tests dial a local TLS server in place of the internet.
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as VmProxy from "./VmProxy.ts";
import {
  fakeUpstream,
  guestRequest,
  guestStream,
  guestTunnel,
  serveProxy,
  TEST_CERT,
} from "./VmProxy.testkit.ts";

const threadId = ThreadId.make("thread-proxy-test");
// Public, so CONNECT checks pass it; tests dial a local server instead.
const PUBLIC_ADDRESS = "93.184.215.14";

const OAUTH = { type: "oauth", accessToken: "sk-ant-oat01-host-secret" } as const;
const API_KEY = { type: "apiKey", apiKey: "sk-ant-api03-host-secret" } as const;

const denyAll: VmProxy.VmNetworkPolicy = {
  allowlist: [],
  providerCredential: () => Effect.undefined,
};

const startProxy = (options: Partial<VmProxy.VmProxyOptions> = {}) =>
  Effect.gen(function* () {
    const proxy = yield* VmProxy.make({ policy: () => Effect.succeed(denyAll), ...options });
    const blocked = yield* Queue.unbounded<VmProxy.VmBlockedRequest>();
    yield* proxy.blocked.pipe(
      Stream.runForEach((event) => Queue.offer(blocked, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const socketPath = yield* serveProxy(proxy, threadId);
    return { socketPath, blocked };
  });

const statusLine = (response: string) => response.split("\r\n", 1)[0];
const body = (response: string) => response.slice(response.indexOf("\r\n\r\n") + 4);

describe("VmProxy", () => {
  it.live("denies requests no route answers and reports the hostname", () =>
    Effect.gen(function* () {
      const { socketPath, blocked } = yield* startProxy();

      const absolute = yield* guestRequest(
        socketPath,
        "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
      );
      assert.equal(statusLine(absolute), "HTTP/1.1 403 Forbidden");
      assert.include(body(absolute), "example.com");
      assert.include(body(absolute), "T3 Code's VM network policy");
      assert.deepEqual(yield* Queue.take(blocked), {
        threadId,
        hostname: "example.com",
        method: "GET",
      });

      const originForm = yield* guestRequest(
        socketPath,
        "POST /upload HTTP/1.1\r\nHost: Files.Example.org:8080\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc",
      );
      assert.equal(statusLine(originForm), "HTTP/1.1 403 Forbidden");
      assert.include(body(originForm), "files.example.org");
      assert.deepEqual(yield* Queue.take(blocked), {
        threadId,
        hostname: "files.example.org",
        method: "POST",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("tunnels CONNECT to allowlisted hosts on port 443, dialing the checked address", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["tunneled ok"] }));
      const dialed: Array<unknown> = [];
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Effect.succeed({ ...denyAll, allowlist: ["allowed.example", "*.example.net"] }),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: (input) => {
          dialed.push(input);
          return NodeNet.connect(upstream.port, "127.0.0.1");
        },
      });

      for (const authority of ["allowed.example:443", "Deep.Sub.Example.Net:443"]) {
        const result = yield* guestTunnel(socketPath, authority, "allowed.example");
        assert.equal(statusLine(result.connect), "HTTP/1.1 200 Connection Established");
        assert.include(result.tunneled, "tunneled ok");
        assert.equal((yield* Queue.take(upstream.requests)).url, "/through");
      }
      assert.deepEqual(dialed, [
        {
          hostname: "allowed.example",
          port: 443,
          addresses: [{ address: PUBLIC_ADDRESS, family: 4 }],
        },
        {
          hostname: "deep.sub.example.net",
          port: 443,
          addresses: [{ address: PUBLIC_ADDRESS, family: 4 }],
        },
      ]);
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("denies CONNECT to other hosts, ports, IP literals, T3 routes and local addresses", () =>
    Effect.gen(function* () {
      const dialed: Array<unknown> = [];
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Effect.succeed({
            ...denyAll,
            allowlist: ["allowed.example", "*.example.net", "api.t3.internal", "rebind.example"],
          }),
        lookup: (hostname) =>
          Effect.succeed(
            hostname === "rebind.example"
              ? [
                  { address: PUBLIC_ADDRESS, family: 4 },
                  { address: "10.1.2.3", family: 4 },
                ]
              : [{ address: PUBLIC_ADDRESS, family: 4 }],
          ),
        dial: (input) => {
          dialed.push(input);
          return NodeNet.connect(1, "127.0.0.1");
        },
      });

      for (const [authority, hostname] of [
        ["other.example:443", "other.example"],
        ["example.net:443", "example.net"],
        ["allowed.example:22", "allowed.example"],
        ["93.184.215.14:443", "93.184.215.14"],
        ["[::1]:443", "::1"],
        ["api.t3.internal:443", "api.t3.internal"],
        ["rebind.example:443", "rebind.example"],
      ] as const) {
        const result = yield* guestTunnel(socketPath, authority, "allowed.example");
        assert.equal(statusLine(result.connect), "HTTP/1.1 403 Forbidden", authority);
        assert.include(body(result.connect), hostname);
        assert.deepEqual(yield* Queue.take(blocked), { threadId, hostname, method: "CONNECT" });
      }
      assert.deepEqual(dialed, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "sends provider requests to the API with the host's OAuth token, streaming the answer",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const upstream = yield* fakeUpstream(() => ({
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "request-id": "req_1",
            "anthropic-ratelimit-unified-status": "allowed",
            connection: "keep-alive",
          },
          chunks: ["event: message_start\n\n", release, "event: message_stop\n\n"],
        }));
        const { socketPath, blocked } = yield* startProxy({
          policy: () =>
            Effect.succeed({ ...denyAll, providerCredential: () => Effect.succeed(OAUTH) }),
          providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
        });

        const payload = '{"model":"claude-haiku-5-5","messages":[]}';
        const received = yield* guestStream(
          socketPath,
          [
            "POST http://api.t3.internal/v1/messages?beta=true HTTP/1.1",
            "Host: api.t3.internal",
            "Authorization: Bearer dummy",
            "X-Api-Key: guest-key",
            "Proxy-Authorization: Basic Z3Vlc3Q=",
            "Proxy-Connection: Keep-Alive",
            "Cookie: session=guest",
            "Anthropic-Beta: extended-cache-ttl-2025-04-11",
            "Anthropic-Version: 2023-06-01",
            "Content-Type: application/json",
            `Content-Length: ${payload.length}`,
            "Connection: close",
            "",
            payload,
          ].join("\r\n"),
        );
        // The first event reaches the guest while the API still holds the rest of the stream.
        const head = yield* Stream.fromQueue(received).pipe(
          Stream.scan(
            () => "",
            (seen: string, chunk) => seen + chunk,
          ),
          Stream.takeUntil((seen) => seen.includes("event: message_start")),
          Stream.runLast,
        );
        yield* Deferred.succeed(release, undefined);
        const rest = yield* Stream.fromQueue(received).pipe(Stream.mkString);
        const response = Option.getOrElse(head, () => "") + rest;

        assert.equal(statusLine(response), "HTTP/1.1 200 OK");
        assert.include(response, "request-id: req_1");
        assert.include(response, "anthropic-ratelimit-unified-status: allowed");
        assert.include(body(response), "event: message_start\n\n");
        assert.include(body(response), "event: message_stop\n\n");
        assert.notInclude(response, OAUTH.accessToken);

        const sent = yield* Queue.take(upstream.requests);
        assert.equal(sent.method, "POST");
        assert.equal(sent.url, "/v1/messages?beta=true");
        assert.equal(sent.body, payload);
        assert.equal(sent.headers.authorization, `Bearer ${OAUTH.accessToken}`);
        assert.equal(
          sent.headers["anthropic-beta"],
          "extended-cache-ttl-2025-04-11,oauth-2025-04-20",
        );
        assert.equal(sent.headers["anthropic-version"], "2023-06-01");
        for (const header of ["x-api-key", "proxy-authorization", "proxy-connection", "cookie"]) {
          assert.isUndefined(sent.headers[header], header);
        }
        assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("sends an API key instead when that is the host's credential", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ['{"input_tokens":3}'] }));
      const { socketPath } = yield* startProxy({
        policy: () =>
          Effect.succeed({ ...denyAll, providerCredential: () => Effect.succeed(API_KEY) }),
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });

      const response = yield* guestRequest(
        socketPath,
        "POST /v1/messages/count_tokens HTTP/1.1\r\nHost: api.t3.internal\r\nX-Api-Key: dummy\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(response), "HTTP/1.1 200 OK");
      assert.include(body(response), '{"input_tokens":3}');
      assert.notInclude(response, API_KEY.apiKey);
      const sent = yield* Queue.take(upstream.requests);
      assert.equal(sent.url, "/v1/messages/count_tokens");
      assert.equal(sent.headers["x-api-key"], API_KEY.apiKey);
      assert.isUndefined(sent.headers.authorization);
      assert.isUndefined(sent.headers["anthropic-beta"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("opens only the Messages API on the provider route", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["reached"] }));
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Effect.succeed({ ...denyAll, providerCredential: () => Effect.succeed(OAUTH) }),
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });

      for (const [method, target] of [
        ["GET", "/v1/models"],
        ["GET", "/v1/messages"],
        ["POST", "/api/oauth/claude_cli/create_api_key"],
        ["POST", "/v1/messages/../../api/oauth/profile"],
        ["POST", "/v1/messages/%2e%2e/batches"],
        ["POST", "/v1/files"],
      ] as const) {
        const response = yield* guestRequest(
          socketPath,
          `${method} ${target} HTTP/1.1\r\nHost: api.t3.internal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(statusLine(response), "HTTP/1.1 403 Forbidden", target);
        assert.include(body(response), "api.t3.internal only answers the Messages API");
        assert.deepEqual(yield* Queue.take(blocked), {
          threadId,
          hostname: "api.t3.internal",
          method,
        });
      }
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("answers 401 without calling the API when the host has no credential", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["reached"] }));
      const { socketPath } = yield* startProxy({
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });

      const response = yield* guestRequest(
        socketPath,
        "POST /v1/messages HTTP/1.1\r\nHost: api.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(response), "HTTP/1.1 401 Unauthorized");
      assert.equal(JSON.parse(body(response)).error.type, "authentication_error");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("retries once with a renewed credential after the API rejects the first", () =>
    Effect.gen(function* () {
      const renewed = { type: "oauth", accessToken: "sk-ant-oat01-renewed" } as const;
      const upstream = yield* fakeUpstream((request) =>
        request.headers.authorization === `Bearer ${renewed.accessToken}`
          ? { status: 200, chunks: ["answered"] }
          : { status: 401, chunks: ['{"type":"error"}'] },
      );
      const { socketPath } = yield* startProxy({
        policy: () =>
          Effect.succeed({
            ...denyAll,
            providerCredential: ({ refresh }) => Effect.succeed(refresh ? renewed : OAUTH),
          }),
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });

      const response = yield* guestRequest(
        socketPath,
        "POST /v1/messages HTTP/1.1\r\nHost: api.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(response), "HTTP/1.1 200 OK");
      assert.include(body(response), "answered");
      const first = yield* Queue.take(upstream.requests);
      const second = yield* Queue.take(upstream.requests);
      assert.deepEqual([first.body, second.body], ["{}", "{}"]);
      assert.notInclude(response, renewed.accessToken);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
