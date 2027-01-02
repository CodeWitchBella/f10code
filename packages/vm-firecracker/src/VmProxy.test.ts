// oxlint-disable effecttsgo/node-builtin-import -- Node's crypto reads and signs the certificates under test.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId, type VmReachableHosts } from "@t3tools/contracts/vm";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as VmProxy from "./VmProxy.ts";
import { loginVmId, vmGuestProxyEnv } from "./VmRuntime.ts";
import {
  fakeMcp,
  fakeUpstream,
  forgedPush,
  guestRequest,
  guestStream,
  guestTunnel,
  packDelta,
  runGit,
  serveProxy,
  serveProxyTcp,
  TEST_CERT,
  ownThread,
  type UpstreamReply,
} from "./VmProxy.testkit.ts";
import {
  mirrorPrefix,
  pullRequestHeadRef,
  vmFilesRef,
  vmLocalOnlyRef,
  vmStartRef,
  vmUncommittedRef,
} from "./gitRefs.ts";

const threadId = ThreadId.make("thread-proxy-test");
const vmId = VmId.make(threadId);
// Public, so CONNECT checks pass it; tests dial a local server instead.
const PUBLIC_ADDRESS = "93.184.215.14";

const OAUTH = { type: "oauth", accessToken: "sk-ant-oat01-host-secret" } as const;
const API_KEY = { type: "apiKey", apiKey: "sk-ant-api03-host-secret" } as const;

const denyAll: VmProxy.VmNetworkPolicy = {
  allowlist: [],
  downloadHosts: [],
  credentials: [],
  providerCredential: () => Effect.undefined,
  git: undefined,
  mcp: () => Effect.undefined,
};

const startProxy = (
  options: Partial<VmProxy.VmProxyOptions> = {},
  holdsVm?: (holds: boolean) => void,
) =>
  Effect.gen(function* () {
    const proxy = yield* VmProxy.make({
      thread: ownThread,
      policy: () => Effect.succeed(denyAll),
      ...options,
    });
    const blocked = yield* Queue.unbounded<VmProxy.VmBlockedRequest>();
    yield* proxy.blocked.pipe(
      Stream.runForEach((event) => Queue.offer(blocked, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const socketPath = yield* serveProxy(proxy, vmId, holdsVm);
    return { proxy, socketPath, blocked };
  });

/** `ca`'s file as versions before the serial fix could write it: a leading zero byte in the serial. */
const withIllegalSerial = (pem: string) => {
  const [key = "", encoded = ""] = pem.split("-----BEGIN CERTIFICATE-----");
  const bytes = Buffer.from(encoded.replace(/-----.*-----|\s/gu, ""), "base64");
  // SEQUENCE (4-byte header) { tbs SEQUENCE (4-byte header) { version, serial INTEGER, … }, … }
  const tbs = bytes.subarray(4, 8 + bytes.readUInt16BE(6));
  const serial = tbs.indexOf(Buffer.from([0x02, 0x10])) + 2;
  tbs[serial] = 0;
  tbs[serial + 1]! &= 0x7f;
  const signature = NodeCrypto.sign("sha256", tbs, key);
  const rest = Buffer.concat([
    tbs,
    Buffer.from("300a06082a8648ce3d040302", "hex"),
    Buffer.from([0x03, signature.length + 1, 0]),
    signature,
  ]);
  const header = Buffer.from([0x30, 0x82, rest.length >> 8, rest.length & 0xff]);
  const body = Buffer.concat([header, rest])
    .toString("base64")
    .match(/.{1,64}/gu)!
    .join("\n");
  return `${key}-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
};

const statusLine = (response: string) => response.split("\r\n", 1)[0];
const body = (response: string) => response.slice(response.indexOf("\r\n\r\n") + 4);

describe("VmProxy", () => {
  it.effect("replaces a CA file only for the illegal serial of earlier versions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-ca-" });
      const file = path.join(directory, "proxy-ca.pem");
      yield* VmProxy.loadOrCreateCa(file);
      const illegal = withIllegalSerial(yield* fs.readFileString(file));
      yield* fs.writeFileString(file, illegal);
      const servers = yield* Effect.all(
        Array.from({ length: 4 }, () => VmProxy.loadOrCreateCa(file)),
        { concurrency: "unbounded" },
      );
      const saved = yield* fs.readFileString(file);
      assert.isTrue(new NodeCrypto.X509Certificate(servers[0]!.certificate).ca);
      for (const { certificate } of servers) assert.include(saved, certificate);
      assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
      assert.deepEqual(yield* fs.readDirectory(directory), ["proxy-ca.pem"]);

      // Anything else unusable may be someone's: another key, more in the file, or cut short.
      const otherKey = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      for (const unusable of [
        otherKey + illegal.slice(illegal.indexOf("-----BEGIN CERTIFICATE")),
        `${illegal}# mine\n`,
        illegal.slice(0, -100),
      ]) {
        yield* fs.writeFileString(file, unusable);
        yield* VmProxy.loadOrCreateCa(file);
        assert.equal(yield* fs.readFileString(file), unusable);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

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

  it.live("intercepts hosts with a credential and adds it, signed by the CA guests fetch", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream((request) => ({
        status: 200,
        chunks: [`saw ${request.url}`],
      }));
      const dialed: Array<string> = [];
      const pypi = { name: "authorization", value: "Basic X190b2tlbl9fOnB5cGktaG9zdC1zZWNyZXQ=" };
      const wildcard = {
        host: "*.example",
        header: { name: "x-wildcard", value: "wildcard-secret" },
      };
      const credentials = yield* Ref.make<ReadonlyArray<VmProxy.VmHostCredential>>([
        wildcard,
        { host: "allowed.example", header: pypi },
      ]);
      const { proxy, socketPath, blocked } = yield* startProxy({
        policy: () =>
          Ref.get(credentials).pipe(
            Effect.map((entries) => ({
              ...denyAll,
              allowlist: ["*.example", "plain.example.net"],
              credentials: entries,
            })),
          ),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: (input) => {
          dialed.push(input.hostname);
          return NodeNet.connect(upstream.port, "127.0.0.1");
        },
        upstreamCa: TEST_CERT,
      });

      const ca = body(
        yield* guestRequest(
          socketPath,
          "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
        ),
      );
      assert.include(ca, "BEGIN CERTIFICATE");

      const result = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example", {
        ca,
        request:
          "GET /simple/pkg/ HTTP/1.1\r\nHost: allowed.example\r\nAuthorization: Bearer t3-vm-placeholder\r\nConnection: close\r\n\r\n",
      });
      assert.equal(statusLine(result.connect), "HTTP/1.1 200 Connection Established");
      assert.include(result.tunneled, "saw /simple/pkg/");
      assert.notInclude(result.tunneled, "pypi-host-secret");
      const sent = yield* Queue.take(upstream.requests);
      assert.equal(sent.headers.authorization, pypi.value);
      assert.isUndefined(sent.headers["x-wildcard"]);
      assert.equal(sent.headers.host, "allowed.example");

      // The upstream's certificate is checked against the tunnel's host (the test one names only
      // allowed.example).
      const unverified = yield* guestTunnel(socketPath, "other.example:443", "other.example", {
        ca,
        request: "GET / HTTP/1.1\r\nHost: other.example\r\nConnection: close\r\n\r\n",
      });
      assert.equal(statusLine(unverified.tunneled ?? ""), "HTTP/1.1 502 Bad Gateway");

      // Without the exact entry, the wildcard covers it; a host without one is a plain tunnel.
      yield* Ref.set(credentials, [wildcard]);
      const covered = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example", {
        ca,
        request: "GET / HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      });
      assert.include(covered.tunneled, "saw /");
      assert.equal((yield* Queue.take(upstream.requests)).headers["x-wildcard"], "wildcard-secret");
      const plain = yield* guestTunnel(socketPath, "plain.example.net:443", "allowed.example");
      assert.include(plain.tunneled, "saw /through");
      assert.isUndefined((yield* Queue.take(upstream.requests)).headers["x-wildcard"]);
      // A setup's image can go to others, so it runs without what was given to this VM alone.
      yield* Ref.set(credentials, [{ host: "allowed.example", header: pypi, vmOnly: true }]);
      const setupSocket = yield* serveProxy(proxy, vmId, () => {}, true);
      const setup = yield* guestTunnel(setupSocket, "allowed.example:443", "allowed.example");
      assert.include(setup.tunneled, "saw /through");
      assert.isUndefined((yield* Queue.take(upstream.requests)).headers.authorization);
      // Turned off for a host, no wider entry stands in for it.
      yield* Ref.set(credentials, [wildcard, { host: "allowed.example" }]);
      const without = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example");
      assert.include(without.tunneled, "saw /through");
      assert.isUndefined((yield* Queue.take(upstream.requests)).headers["x-wildcard"]);
      assert.deepEqual(dialed, [
        "allowed.example",
        "other.example",
        "allowed.example",
        "plain.example.net",
        "allowed.example",
        "allowed.example",
      ]);
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never gives a guest the credential back in an answer's headers", () =>
    Effect.gen(function* () {
      const user = "robot";
      const password = "hunter2+Value/9";
      const pair = Buffer.from(`${user}:${password}`).toString("base64");
      let reflected: Partial<UpstreamReply> = {};
      let connections = 0;
      const upstream = yield* fakeUpstream((request) => ({
        status: 200,
        chunks: ["ok"],
        ...(request.url.startsWith("/login")
          ? {
              status: 302,
              statusMessage: `Try ${decodeURIComponent(request.url.slice(1))}`,
              headers: {
                location: `https://allowed.example${request.url}&next=${request.body}`,
                "x-again": decodeURIComponent(request.url),
                "x-from": String(request.headers["x-forwarded-user"]),
              },
            }
          : reflected),
      }));
      const credential = yield* Ref.make<{ name: string; value: string } | undefined>({
        name: "authorization",
        value: `Basic ${pair}`,
      });
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Ref.get(credential).pipe(
            Effect.map((header) => ({
              ...denyAll,
              allowlist: ["allowed.example"],
              credentials: [
                header === undefined
                  ? { host: "*.example", header: { name: "x-other", value: "other-value" } }
                  : { host: "allowed.example", header },
              ],
            })),
          ),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: () => {
          connections += 1;
          // Nothing listens on the first address: going on to the next must not upset TLS.
          return NodeNet.connect({
            host: "allowed.example",
            port: upstream.port,
            autoSelectFamily: true,
            lookup: (_host, _options, done) =>
              done(null, [
                { address: "127.0.0.9", family: 4 },
                { address: "::1", family: 6 },
                { address: "127.0.0.1", family: 4 },
              ]),
          });
        },
        upstreamCa: TEST_CERT,
      });
      const ca = body(
        yield* guestRequest(
          socketPath,
          "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
        ),
      );
      const ask = (start: string, rest = "Connection: close\r\n\r\n") =>
        guestTunnel(socketPath, "allowed.example:443", "allowed.example", {
          ca,
          request: `${start} HTTP/1.1\r\nHost: allowed.example\r\n${rest}`,
        }).pipe(Effect.map(({ tunneled }) => tunneled ?? ""));

      reflected = {
        status: 302,
        statusMessage: `No ${password}`,
        headers: {
          "access-control-allow-origin": `Basic ${pair}`,
          location: `https://allowed.example/?key=${encodeURIComponent(password)}`,
          "set-cookie": ["theme=dark", `auth=${pair.toLowerCase()}`],
          "x-request-id": password.toUpperCase(),
          "x-user": user,
          [`x-${encodeURIComponent(password)}`]: "named",
        },
      };
      const answer = yield* ask("GET /");
      const removed = "[removed by T3 Code]";
      assert.equal(statusLine(answer), `HTTP/1.1 302 ${removed}`);
      for (const line of [
        `access-control-allow-origin: ${removed}`,
        `location: ${removed}`,
        "set-cookie: theme=dark",
        `set-cookie: ${removed}`,
        `x-request-id: ${removed}`,
        "x-user: robot",
      ]) {
        assert.include(answer, line);
      }
      assert.notInclude(answer, "named");
      yield* Queue.take(upstream.requests);

      // A host that repeats the request must not tell a right guess from a wrong one.
      const guess = (value: string, encode: (value: string) => string) =>
        Effect.gen(function* () {
          const answers = [
            yield* ask(`GET /login?key=${encode(value)}`),
            yield* ask(
              "GET /login?key=a",
              `X-Forwarded-User: ${encode(value)}\r\nConnection: close\r\n\r\n`,
            ),
            yield* ask(
              "POST /login?key=a",
              `Content-Length: ${encode(value).length}\r\nConnection: close\r\n\r\n${encode(value)}`,
            ),
          ];
          for (const _ of answers) yield* Queue.take(upstream.requests);
          return answers.map((text) =>
            text
              .replace(/^date: .*$/imu, "")
              .replaceAll(encode(value), "GUESS")
              .replaceAll(encodeURIComponent(value), "GUESS")
              .replaceAll(value, "GUESS"),
          );
        });
      const encodings = [
        encodeURIComponent,
        (value: string) => encodeURIComponent(encodeURIComponent(value)),
      ];
      const pairOf = (secret: string) => Buffer.from(`${user}:${secret}`).toString("base64");
      for (const encode of encodings) {
        for (const of of [(secret: string) => secret, pairOf]) {
          const right = yield* guess(of(password), encode);
          assert.deepEqual(right, yield* guess(of("hunter3+Value/8"), encode));
          assert.notInclude(right.join(), removed);
          assert.include(right.join(), "GUESS");
        }
      }

      // A short secret is part of much else, so only a value that is nothing but it goes.
      yield* Ref.set(credential, { name: "x-api-key", value: "42" });
      reflected = {
        headers: { "x-request-id": "42", "x-count": "142", "content-length": "42" },
        chunks: ["a".repeat(42)],
      };
      const short = yield* ask("GET /");
      assert.include(short, `x-request-id: ${removed}`);
      assert.include(short, "x-count: 142");
      assert.include(short, "content-length: 42");
      yield* Queue.take(upstream.requests);

      assert.equal(statusLine(yield* ask("TRACE /")), "HTTP/1.1 405 Method Not Allowed");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
      // The host gets the body of a GET as one, and nothing after it on that connection.
      yield* ask(
        "GET /",
        "Transfer-Encoding: chunked\r\nExpect: 100-continue\r\nMax-Forwards: 0\r\nConnection: close\r\n\r\n4\r\nbody\r\n0\r\n\r\n",
      );
      const sent = yield* Queue.take(upstream.requests);
      assert.equal(sent.body, "body");
      assert.equal(sent.headers.connection, "close");
      assert.isUndefined(sent.headers.expect);
      assert.isUndefined(sent.headers["max-forwards"]);

      // Nor may a request without the credential leave a connection for a later one that has it.
      yield* Ref.set(credential, undefined);
      connections = 0;
      yield* ask(
        "GET /",
        "Connection: keep-alive, content-length\r\nContent-Length: 4\r\n\r\nbodyGET /next HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      );
      const unread = yield* Queue.take(upstream.requests);
      assert.equal(unread.body, "body");
      assert.equal(unread.headers.connection, "close");
      assert.equal((yield* Queue.take(upstream.requests)).url, "/next");
      assert.equal(connections, 2);
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const fetchCa = (socketPath: string) =>
    guestRequest(
      socketPath,
      "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
    ).pipe(Effect.map(body));

  it.live("sends a download-only host downloads and npm's audits, and not a byte of more", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(({ url }) => ({ status: 200, chunks: [`saw ${url}`] }));
      const policy = yield* Ref.make<VmProxy.VmNetworkPolicy>({
        ...denyAll,
        // The most specific entry decides.
        allowlist: ["*.example"],
        downloadHosts: [{ host: "allowed.example", registry: "npm" }],
        credentials: [{ host: "allowed.example", header: { name: "x-token", value: "secret" } }],
      });
      let connections = 0;
      const { socketPath, blocked } = yield* startProxy({
        policy: () => Ref.get(policy),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: () => {
          connections += 1;
          return NodeNet.connect(upstream.port, "127.0.0.1");
        },
        upstreamCa: TEST_CERT,
      });
      const ca = yield* fetchCa(socketPath);
      const send = (start: string, rest = "\r\n", authority = "allowed.example:443") =>
        guestTunnel(socketPath, authority, "allowed.example", {
          ca,
          request: `${start}\r\nHost: allowed.example\r\nConnection: close\r\n${rest}`,
        }).pipe(Effect.map(({ tunneled }) => tunneled ?? ""));
      const audit = "Content-Length: 2\r\n\r\n{}";
      const bulk = "/-/npm/v1/security/advisories/bulk";

      for (const [start, rest, authority] of [
        ["GET /pkg", undefined, "ALLOWED.Example.:443"],
        ["GET /pkg", "Content-Length: 0\r\nUpgrade: websocket\r\n\r\n"],
        ["GET /pkg HTTP/1.0"],
        ["HEAD /pkg"],
        [`POST ${bulk}`, audit],
        [`POST /api/npm/repo${bulk}`, `Expect: 100-continue\r\n${audit}`],
        [
          "POST /-/npm/v1/security/audits/quick",
          "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
        ],
      ] as const) {
        const line = start.includes("HTTP/") ? start : `${start} HTTP/1.1`;
        const extra = [
          "X-HTTP-Method-Override: PUT",
          "X_Method: PUT",
          "Cookie: a=b",
          "npm-command: audit",
          "User-Agent: npm/11",
          "Accept: */*",
          "Accept-Encoding: gzip",
          "Authorization: Bearer guest",
          "Content-Type: application/json",
          "Content-Encoding: gzip",
          "",
        ].join("\r\n");
        const answer = yield* send(line, `${extra}${rest ?? "\r\n"}`, authority);
        assert.include(answer, "200 OK", start);
        const sent = yield* Queue.take(upstream.requests);
        assert.equal(`${sent.method} ${sent.url}`, start.replace(" HTTP/1.0", ""));
        assert.equal(sent.body, sent.method === "POST" ? "{}" : "");
        assert.equal(sent.headers["x-token"], "secret");
        assert.notInclude(Object.keys(sent.headers).join(), "method");
        assert.isUndefined(sent.headers.upgrade);
        // An audit goes on with what the tools need and nothing else.
        if (sent.method === "POST") {
          assert.deepEqual(Object.keys(sent.headers).toSorted(), [
            "accept",
            "accept-encoding",
            "authorization",
            "connection",
            "content-encoding",
            "content-length",
            "content-type",
            "host",
            "user-agent",
            "x-token",
          ]);
        } else assert.equal(sent.headers.cookie, "a=b");
      }

      connections = 0;
      const chunked = "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Trailer: out\r\n\r\n";
      for (const [start, rest] of [
        ["POST /pkg HTTP/1.1", audit],
        ["POST /pkg HTTP/1.0", audit],
        ["PUT /pkg HTTP/1.1", audit],
        ["PUT /pkg HTTP/1.1", `Expect: 100-continue\r\n${audit}`],
        ["PATCH /pkg HTTP/1.1", chunked],
        ["DELETE /pkg HTTP/1.1"],
        ["OPTIONS /pkg HTTP/1.1"],
        ["TRACE /pkg HTTP/1.1"],
        ["PROPFIND /pkg HTTP/1.1"],
        ["GET /pkg HTTP/1.1", audit],
        ["GET /pkg HTTP/1.1", chunked],
        ["HEAD /pkg HTTP/1.1", audit],
        [`PUT ${bulk} HTTP/1.1`, audit],
        [`POST ${bulk}/x HTTP/1.1`, audit],
        [`POST ${bulk}?x HTTP/1.1`, audit],
        [`POST /a%2f..${bulk} HTTP/1.1`, audit],
        [`POST /a/..${bulk} HTTP/1.1`, audit],
        [`POST /${bulk} HTTP/1.1`, audit],
      ] as const) {
        const answer = yield* send(start, rest);
        assert.equal(
          statusLine(answer.replace("HTTP/1.1 100 Continue\r\n\r\n", "")),
          "HTTP/1.1 403 Download-only host in T3 Code",
          start,
        );
        if (!start.startsWith("HEAD")) {
          assert.include(answer, "allowed.example is download only in this VM thread");
        }
        const [method = ""] = start.split(" ");
        assert.deepEqual(yield* Queue.take(blocked), {
          threadId,
          hostname: "allowed.example",
          method,
          reason: "download-only",
        });
      }

      // Git fetches with a `POST`, and says why only here.
      const git = yield* send("GET /org/repo.git/info/refs?service=git-upload-pack HTTP/1.1");
      assert.include(git, "Git needs more than downloads");
      assert.isTrue((yield* Queue.take(blocked)).git);

      // Another name for the host inside its tunnel, and other forms of its address.
      for (const request of [
        "PUT https://allowed.example/pkg HTTP/1.1\r\nHost: allowed.example\r\n",
        "GET https://other.example/pkg HTTP/1.1\r\nHost: allowed.example\r\n",
        "PUT /pkg HTTP/1.1\r\nHost: other.example\r\n",
      ]) {
        const { tunneled } = yield* guestTunnel(
          socketPath,
          "allowed.example:443",
          "allowed.example",
          { ca, request: `${request}Connection: close\r\n\r\n` },
        );
        assert.match(tunneled ?? "", /^HTTP\/1\.1 403 /, request);
        yield* Queue.take(blocked);
      }
      const plain = yield* guestRequest(
        socketPath,
        "GET http://allowed.example/ HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      );
      assert.equal(statusLine(plain), "HTTP/1.1 403 Forbidden");
      yield* Queue.take(blocked);
      assert.equal(connections, 0);

      // A refused request behind a download on the same connection.
      const { tunneled } = yield* guestTunnel(
        socketPath,
        "allowed.example:443",
        "allowed.example",
        {
          ca,
          request: [
            "GET /first HTTP/1.1\r\nHost: allowed.example\r\n\r\n",
            "PUT /second HTTP/1.1\r\nHost: allowed.example\r\nContent-Length: 2\r\n\r\n{}",
            "GET /third HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
          ].join(""),
        },
      );
      assert.include(tunneled, "saw /first");
      assert.include(tunneled, "saw /third");
      assert.deepEqual(
        [(yield* Queue.take(upstream.requests)).url, (yield* Queue.take(upstream.requests)).url],
        ["/first", "/third"],
      );
      assert.equal((yield* Queue.take(blocked)).method, "PUT");

      // Turned off by the user, tools still ask by themselves, so it is no news.
      yield* Ref.update(policy, (current) => ({
        ...current,
        downloadHosts: [{ host: "*.example", registry: "npm", audit: false as const }],
      }));
      const off = yield* send(`POST ${bulk} HTTP/1.1`, audit);
      assert.include(off, "the user turned audit requests off");
      // No other kind of registry has audits, and that is news.
      yield* Ref.update(policy, (current) => ({
        ...current,
        downloadHosts: [{ host: "*.example" }],
      }));
      assert.include(yield* send(`POST ${bulk} HTTP/1.1`, audit), "is download only");
      assert.equal((yield* Queue.take(blocked)).method, "POST");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));

      // The other way round, a host of its own for all requests: through a tunnel, and with a credential.
      const { credentials } = yield* Ref.get(policy);
      for (const given of [[], credentials]) {
        yield* Ref.update(policy, (current) => ({
          ...current,
          allowlist: ["allowed.example"],
          credentials: given,
        }));
        const { tunneled: answer } = yield* guestTunnel(
          socketPath,
          "allowed.example:443",
          "allowed.example",
          {
            ...(given.length === 0 ? {} : { ca }),
            request: `PUT /pkg HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n${audit}`,
          },
        );
        assert.include(answer, "200 OK");
        const { method, body: sent, headers } = yield* Queue.take(upstream.requests);
        assert.deepEqual([method, sent], ["PUT", "{}"]);
        assert.equal(headers["x-token"], given.length === 0 ? undefined : "secret");
      }
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends what may be uploading to a host once it is download only", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["part", held] }));
      const credentials = [
        { host: "allowed.example", header: { name: "x-token", value: "secret" } },
      ];
      const policy = yield* Ref.make<VmProxy.VmNetworkPolicy>({
        ...denyAll,
        allowlist: ["allowed.example", "plain.example"],
        downloadHosts: [{ host: "down.example" }],
        credentials,
      });
      const dialed = yield* Queue.unbounded<string>();
      const { proxy, socketPath } = yield* startProxy({
        policy: () => Ref.get(policy),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: ({ hostname }) => {
          Queue.offerUnsafe(dialed, hostname);
          return NodeNet.connect(upstream.port, "127.0.0.1");
        },
        upstreamCa: TEST_CERT,
      });
      const ca = yield* fetchCa(socketPath);
      const open = (hostname: string, request: string) =>
        guestTunnel(socketPath, `${hostname}:443`, "allowed.example", {
          ...(hostname === "plain.example" ? {} : { ca }),
          request,
        }).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      const upload = "PUT /pkg HTTP/1.1\r\nHost: allowed.example\r\nContent-Length: 9\r\n\r\npart";
      const uploads = [
        yield* open("plain.example", upload),
        yield* open("allowed.example", upload),
      ];
      yield* Effect.forEach(uploads, () => Queue.take(dialed));

      yield* Ref.update(policy, (current) => ({
        ...current,
        allowlist: [],
        downloadHosts: ["down.example", "allowed.example", "plain.example"].map((host) => ({
          host,
        })),
      }));
      // A download started since then goes on.
      const download = yield* open(
        "allowed.example",
        "GET /pkg HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      );
      assert.equal((yield* Queue.take(upstream.requests)).url, "/pkg");
      yield* proxy.recheck;
      yield* Effect.forEach(uploads, Fiber.join);
      assert.isUndefined(download.pollUnsafe());
      yield* Deferred.succeed(held, undefined);
      assert.include((yield* Fiber.join(download).pipe(Effect.flatten)).tunneled, "part");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("closes open connections to hosts and credentials the thread has lost", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["part", held] }));
      const kept = { host: "kept.example", header: { name: "x-token", value: "kept" } };
      const lost = { host: "allowed.example", header: { name: "x-token", value: "lost" } };
      const policy = yield* Ref.make<VmProxy.VmNetworkPolicy>({
        ...denyAll,
        allowlist: ["*.example", "plain.example.net", "kept.example.net"],
        credentials: [lost],
      });
      const connected = yield* Deferred.make<void>();
      const looked = yield* Deferred.make<void>();
      const proxy = yield* VmProxy.make({
        thread: ownThread,
        policy: () => Ref.get(policy),
        lookup: (hostname) =>
          (hostname === "late.example"
            ? Deferred.succeed(looked, undefined).pipe(Effect.andThen(Deferred.await(connected)))
            : Effect.void
          ).pipe(Effect.as([{ address: PUBLIC_ADDRESS, family: 4 }])),
        dial: () => NodeNet.connect(upstream.port, "127.0.0.1"),
        upstreamCa: TEST_CERT,
      });
      const socketPath = yield* serveProxy(proxy, vmId);
      const ca = body(
        yield* guestRequest(
          socketPath,
          "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
        ),
      );
      const open = (hostname: string, options = {}) =>
        guestTunnel(socketPath, `${hostname}:443`, "allowed.example", options).pipe(
          Effect.exit,
          Effect.forkScoped({ startImmediately: true }),
        );
      let sendMore = (_data: string) => {};
      const [plain, other, intercepted] = [
        yield* open("plain.example.net"),
        yield* open("kept.example.net"),
        yield* open("allowed.example", {
          ca,
          request: "GET /held HTTP/1.1\r\nHost: allowed.example\r\n\r\n",
          onSent: (send: (data: string) => void) => {
            sendMore = send;
          },
        }),
      ];
      yield* Effect.forEach([1, 2, 3], () => Queue.take(upstream.requests));
      // Checked before the change, and connected only after it.
      const late = yield* guestRequest(
        socketPath,
        "CONNECT late.example:443 HTTP/1.1\r\n\r\n",
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(looked);

      yield* Ref.set(policy, {
        ...denyAll,
        allowlist: ["allowed.example", "kept.example.net"],
        credentials: [kept, { host: "allowed.example" }],
      });
      // Sent without the credential while the answer to the one that had it still comes in.
      sendMore("GET /next HTTP/1.1\r\nHost: allowed.example\r\n\r\n");
      yield* Queue.take(upstream.requests);
      yield* proxy.recheck;
      yield* Fiber.join(plain);
      yield* Fiber.join(intercepted);
      yield* Deferred.succeed(connected, undefined);
      assert.equal(yield* Fiber.join(late), "");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
      assert.isUndefined(other.pollUnsafe());
      yield* Deferred.succeed(held, undefined);
      const finished = yield* Fiber.join(other).pipe(Effect.flatten);
      assert.include(finished.tunneled, "part");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never sends a credential to a host other than the one its tunnel checked", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["reached"] }));
      const allowlist = yield* Ref.make<ReadonlyArray<string>>(["allowed.example", "evil.example"]);
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Ref.get(allowlist).pipe(
            Effect.map((entries) => ({
              ...denyAll,
              allowlist: entries,
              credentials: [
                { host: "allowed.example", header: { name: "private-token", value: "secret" } },
              ],
            })),
          ),
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: () => NodeNet.connect(upstream.port, "127.0.0.1"),
        upstreamCa: TEST_CERT,
      });
      const ca = body(
        yield* guestRequest(
          socketPath,
          "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
        ),
      );

      for (const request of [
        "GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: allowed.example:8443\r\nConnection: close\r\n\r\n",
        "GET https://evil.example/ HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      ]) {
        const result = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example", {
          ca,
          request,
        });
        assert.equal(statusLine(result.tunneled ?? ""), "HTTP/1.1 403 Forbidden");
        assert.equal((yield* Queue.take(blocked)).hostname, "allowed.example");
      }

      // Taking a host off the allowlist applies to tunnels already open.
      yield* Ref.set(allowlist, []);
      const removed = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example", {
        ca,
        request: "GET / HTTP/1.1\r\nHost: allowed.example\r\nConnection: close\r\n\r\n",
      });
      assert.equal(statusLine(removed.connect), "HTTP/1.1 403 Forbidden");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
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

  it.live("gives a page drawn on the host the allowlist and none of the guest's other routes", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["tunneled ok"] }));
      const dialed: Array<string> = [];
      const hosts = yield* Ref.make<VmReachableHosts>({
        allowlist: ["allowed.example", "api.t3.internal", "lan.example", "*.held.example"],
        downloadHosts: [{ host: "npm.held.example" }],
      });
      const proxy = yield* VmProxy.servePage({
        hosts: Ref.get(hosts),
        lookup: (hostname) =>
          Effect.succeed([
            { address: hostname === "lan.example" ? "192.168.1.1" : PUBLIC_ADDRESS, family: 4 },
          ]),
        dial: ({ hostname }) => {
          dialed.push(hostname);
          return NodeNet.connect(upstream.port, "127.0.0.1");
        },
      });
      // Node reads a path of digits as a port on localhost.
      const address = String(proxy.port);
      const connect = (authority: string) => guestTunnel(address, authority, "allowed.example");

      assert.include((yield* connect("allowed.example:443")).tunneled, "tunneled ok");
      for (const authority of [
        "other.example:443",
        "lan.example:443",
        "127.0.0.1:443",
        "localhost:443",
        "allowed.example:80",
        "api.t3.internal:443",
        "npm.held.example:443",
        "www.held.example:443",
      ]) {
        const { connect: answer } = yield* connect(authority);
        assert.equal(statusLine(answer), "HTTP/1.1 403 Forbidden", authority);
      }
      for (const host of ["ca.t3.internal", "mcp.t3.internal", "allowed.example", "localhost"]) {
        const answer = yield* guestRequest(
          address,
          `GET http://${host}/ca.pem HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(statusLine(answer), "HTTP/1.1 403 Forbidden", host);
      }
      assert.includeMembers(
        [...proxy.blocked],
        ["other.example", "localhost", "http://ca.t3.internal"],
      );
      assert.deepEqual([...proxy.downloadOnly], ["npm.held.example", "www.held.example"]);
      // Those the thread may reach, for a reader to be told which of them a page can't.
      assert.deepEqual(
        [...proxy.asked],
        ["allowed.example", "npm.held.example", "www.held.example"],
      );
      // Removing a host applies to the page's next connection.
      yield* Ref.set(hosts, { allowlist: [], downloadHosts: [] });
      const removed = yield* connect("allowed.example:443");
      assert.equal(statusLine(removed.connect), "HTTP/1.1 403 Forbidden");
      assert.deepEqual(dialed, ["allowed.example"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a VM's connections past its cap until one closes, counting each VM apart", () =>
    Effect.gen(function* () {
      const proxy = yield* VmProxy.make({
        thread: ownThread,
        policy: () => Effect.succeed(denyAll),
        maxConnectionsPerVm: 1,
      });
      const socketPath = yield* serveProxy(proxy, vmId);
      const otherVm = yield* serveProxy(proxy, VmId.make("thread-proxy-other"));
      const request = (connection: string) =>
        `GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: ${connection}\r\n\r\n`;

      // Each closed connection gives its slot back.
      for (let attempt = 0; attempt < 3; attempt++) {
        const answer = yield* guestRequest(socketPath, request("close"));
        assert.equal(statusLine(answer), "HTTP/1.1 403 Forbidden");
      }

      // Kept alive after its answer, this connection holds the VM's only slot.
      const held = yield* guestStream(socketPath, request("keep-alive"));
      assert.equal(statusLine(yield* Queue.take(held)), "HTTP/1.1 403 Forbidden");
      const refused = yield* guestRequest(socketPath, request("close"));
      assert.equal(statusLine(refused), "HTTP/1.1 503 Service Unavailable");
      assert.include(body(refused), "already has 1 connections open");
      const other = yield* guestRequest(otherVm, request("close"));
      assert.equal(statusLine(other), "HTTP/1.1 403 Forbidden");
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
            "Proxy-Authorization: Basic dGhyZWFkLXByb3h5LXRlc3Q6dDM=",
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

  it.live("gives a project's setup the thread's network but none of its routes but the CA", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["reached"] }));
      const mcp = yield* fakeMcp(() => ({ status: 200, chunks: ["reached"] }));
      const proxy = yield* VmProxy.make({
        thread: ownThread,
        serveMcp: mcp.serveMcp,
        policy: () =>
          Effect.succeed({
            ...denyAll,
            allowlist: ["allowed.example"],
            downloadHosts: [{ host: "down.example" }],
            providerCredential: () => Effect.succeed(API_KEY),
            git: {
              workspaceRoot: "/projects/app",
              branch: "t3/vm",
              guestHasCommit: () => Effect.succeed(false),
            },
            mcp: () => Effect.succeed({ authorization: "Bearer t" }),
          }),
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        dial: () => NodeNet.connect(upstream.port, "127.0.0.1"),
      });
      const socketPath = yield* serveProxy(proxy, vmId, () => {}, true);

      for (const host of ["api.t3.internal", "git.t3.internal", "mcp.t3.internal"]) {
        const response = yield* guestRequest(
          socketPath,
          `POST ${host.startsWith("mcp.") ? "/mcp" : "/v1/messages"} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        );
        assert.equal(statusLine(response), "HTTP/1.1 403 Forbidden", host);
      }
      const ca = yield* guestRequest(
        socketPath,
        "GET /ca.pem HTTP/1.1\r\nHost: ca.t3.internal\r\nConnection: close\r\n\r\n",
      );
      assert.equal(statusLine(ca), "HTTP/1.1 200 OK");
      const tunnel = yield* guestTunnel(socketPath, "allowed.example:443", "allowed.example");
      assert.equal(statusLine(tunnel.connect), "HTTP/1.1 200 Connection Established");
      const upload = yield* guestTunnel(socketPath, "down.example:443", "down.example", {
        ca: body(ca),
        request: "PUT / HTTP/1.1\r\nHost: down.example\r\nConnection: close\r\n\r\n",
      });
      assert.include(upload.tunneled, "403 Download-only host");
      // Only the tunnel's request reached upstream; the provider route forwarded nothing.
      assert.equal((yield* Queue.take(upstream.requests)).url, "/through");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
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

  it.live("answers a replay thread itself, before anything reads the host's credential", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 200, chunks: ["from the API"] }));
      const policies = yield* Ref.make(0);
      const replay = yield* Ref.make<VmProxy.VmProviderReplay | "unknown" | undefined>(
        ({ path, body: sent, response }) =>
          Effect.sync(() => void response.end(`replayed ${path} ${sent.toString()}`)),
      );
      const { socketPath } = yield* startProxy({
        policy: () =>
          Ref.update(policies, (count) => count + 1).pipe(
            Effect.as({ ...denyAll, providerCredential: () => Effect.succeed(OAUTH) }),
          ),
        providerOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
        replay: (asked) => (asked === threadId ? Ref.get(replay) : Effect.undefined),
      });
      const ask = guestRequest(
        socketPath,
        "POST /v1/messages HTTP/1.1\r\nHost: api.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );

      assert.include(body(yield* ask), "replayed /v1/messages {}");
      // A guest whose request crashes the replay still gets an answer.
      yield* Ref.set(replay, () => Effect.die(new RangeError("Maximum call stack size exceeded")));
      assert.equal(statusLine(yield* ask), "HTTP/1.1 500 Internal Server Error");
      // A thread that might be a replay is refused, not sent on.
      yield* Ref.set(replay, "unknown");
      assert.equal(statusLine(yield* ask), "HTTP/1.1 503 Service Unavailable");
      assert.equal(yield* Ref.get(policies), 0);
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));

      yield* Ref.set(replay, undefined);
      assert.include(body(yield* ask), "from the API");
      assert.equal(
        (yield* Queue.take(upstream.requests)).headers.authorization,
        `Bearer ${OAUTH.accessToken}`,
      );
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

  it.live("sends Codex's model requests alone to ChatGPT, as the host's account", () =>
    Effect.gen(function* () {
      const credential = yield* Ref.make<VmProxy.VmProviderCredential>({
        type: "chatgpt",
        accessToken: "host-access",
        accountId: "host-account",
      });
      const upstream = yield* fakeUpstream(() => ({
        status: 200,
        headers: { "set-cookie": "session=host", "x-echo": "Bearer host-access" },
        chunks: ["answered"],
      }));
      const { socketPath, blocked } = yield* startProxy({
        policy: () =>
          Effect.succeed({
            ...denyAll,
            providerCredential: () => Ref.get(credential),
          }),
        codexOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });
      const ask = (method: string, target: string) =>
        guestRequest(
          socketPath,
          `${method} http://codex.t3.internal${target} HTTP/1.1\r\nHost: codex.t3.internal\r\nAuthorization: Bearer guest\r\nChatGPT-Account-Id: guest\r\nX-Codex-Turn-State: kept\r\nX-New-Header: guest\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        );

      const answered = yield* ask("POST", "/backend-api/codex/responses");
      assert.equal(statusLine(answered), "HTTP/1.1 200 OK");
      assert.include(body(answered), "answered");
      assert.notMatch(answered, /host-access|session=host/u);
      const sent = yield* Queue.take(upstream.requests);
      assert.equal(sent.headers.authorization, "Bearer host-access");
      assert.equal(sent.headers["chatgpt-account-id"], "host-account");
      assert.equal(sent.headers["x-codex-turn-state"], "kept");
      assert.isUndefined(sent.headers["x-new-header"]);

      for (const [method, target] of [
        ["GET", "/backend-api/codex/responses"],
        ["POST", "/backend-api/codex/responses/compact"],
        ["POST", "/backend-api/codex/../me"],
        ["POST", "/backend-api/codex/%72esponses"],
        ["GET", "/backend-api/accounts/check"],
      ] as const) {
        assert.equal(statusLine(yield* ask(method, target)), "HTTP/1.1 403 Forbidden", target);
        assert.equal((yield* Queue.take(blocked)).hostname, "codex.t3.internal");
      }
      // Another kind of login never goes to ChatGPT, nor another provider's to either address.
      for (const [login, target] of [
        [{ type: "openAiKey", apiKey: "sk-host" }, "/backend-api/codex/responses"],
        [{ type: "openAiSharing", accessToken: "host-sharing" }, "/v1/alpha/search"],
        [OAUTH, "/backend-api/codex/responses"],
        [API_KEY, "/v1/responses"],
      ] as const) {
        yield* Ref.set(credential, login);
        assert.equal(statusLine(yield* ask("POST", target)), "HTTP/1.1 403 Forbidden");
      }
      yield* Ref.set(credential, { type: "refused", message: "Use another account." });
      assert.include(body(yield* ask("POST", "/v1/responses")), "Use another account.");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));

      yield* Ref.set(credential, { type: "openAiKey", apiKey: "sk-host", project: "host-project" });
      assert.equal(statusLine(yield* ask("POST", "/v1/responses")), "HTTP/1.1 200 OK");
      const { headers } = yield* Queue.take(upstream.requests);
      assert.equal(headers.authorization, "Bearer sk-host");
      assert.equal(headers["openai-project"], "host-project");
      assert.isUndefined(headers["chatgpt-account-id"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Codex answers a 401 by renewing its placeholder at auth.openai.com, and waits for a WebSocket.
  it.live("tells Codex neither to renew its login nor to wait for a WebSocket", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(() => ({ status: 401, chunks: ["expired"] }));
      const { socketPath } = yield* startProxy({
        policy: () =>
          Effect.succeed({
            ...denyAll,
            providerCredential: () =>
              Effect.succeed({ type: "chatgpt" as const, accessToken: "host-access" }),
          }),
        codexOrigin: { host: "127.0.0.1", port: upstream.port, ca: TEST_CERT },
      });
      const request =
        "POST http://codex.t3.internal/backend-api/codex/responses HTTP/1.1\r\nHost: codex.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";

      assert.equal(statusLine(yield* guestRequest(socketPath, request)), "HTTP/1.1 403 Forbidden");
      const tunneled = yield* guestRequest(
        socketPath,
        "CONNECT codex.t3.internal:80 HTTP/1.1\r\nHost: codex.t3.internal:80\r\n\r\nGET /backend-api/codex/responses HTTP/1.1\r\nHost: codex.t3.internal\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
      assert.include(tunneled, "HTTP/1.1 426 Upgrade Required");
      yield* Queue.take(upstream.requests);
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Claude's lease covers its MCP traffic, so its open subscription stream can't pin a sleeping VM.
  it.live("lets an idle VM hibernate through an open MCP stream, but not other traffic", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { serveMcp } = yield* fakeMcp(() => ({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        chunks: ["data: first\n\n", release],
      }));
      const holds: Array<boolean> = [];
      const { socketPath } = yield* startProxy(
        {
          serveMcp,
          policy: () =>
            Effect.succeed({
              ...denyAll,
              mcp: () => Effect.succeed({ authorization: "Bearer host-mcp-token" }),
            }),
        },
        (held) => holds.push(held),
      );
      const payload = '{"jsonrpc":"2.0","id":"listen:0","method":"subscriptions/listen"}';
      const listen = yield* guestStream(
        socketPath,
        [
          "POST http://mcp.t3.internal/mcp HTTP/1.1",
          "Host: mcp.t3.internal",
          "Accept: application/json, text/event-stream",
          "Content-Type: application/json",
          `Content-Length: ${payload.length}`,
          "",
          payload,
        ].join("\r\n"),
      );
      yield* Stream.fromQueue(listen).pipe(
        Stream.scan(
          () => "",
          (seen: string, chunk) => seen + chunk,
        ),
        Stream.takeUntil((seen) => seen.includes("data: first")),
        Stream.runDrain,
      );
      assert.deepEqual(holds, [false]);

      yield* guestRequest(
        socketPath,
        "GET http://example.org/ HTTP/1.1\r\nHost: example.org\r\nConnection: close\r\n\r\n",
      );
      yield* guestRequest(
        socketPath,
        "CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n",
      );
      // The first only until its answer, as its connection may stay open for longer.
      assert.deepEqual(holds, [false, true, false, true]);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "serves MCP requests with the thread's current token and none of the guest's credentials",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const upstream = yield* fakeMcp(() => ({
          status: 200,
          headers: { "content-type": "text/event-stream", "mcp-session-id": "session-1" },
          chunks: ["event: message\ndata: first\n\n", release, "data: last\n\n"],
        }));
        // Tokens rotate, so the route reads the current one for every request.
        const token = yield* Ref.make("Bearer host-mcp-token-1");
        const { socketPath, blocked } = yield* startProxy({
          serveMcp: upstream.serveMcp,
          policy: () =>
            Effect.succeed({
              ...denyAll,
              mcp: () => Ref.get(token).pipe(Effect.map((authorization) => ({ authorization }))),
            }),
        });
        const payload = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}';
        const request = [
          "POST http://mcp.t3.internal/mcp HTTP/1.1",
          "Host: mcp.t3.internal",
          "Authorization: Bearer guest-token",
          "Proxy-Authorization: Basic dGhyZWFkLXByb3h5LXRlc3Q6dDM=",
          "Origin: http://mcp.t3.internal",
          "Cookie: session=guest",
          "T3-Tool-Exposure: deferred",
          "T3-Mode-Limit: full-access",
          "X-Forwarded-Proto: https",
          "X-Forwarded-Host: evil.example",
          "Forwarded: host=evil.example",
          "Accept: application/json, text/event-stream",
          "Content-Type: application/json",
          "Mcp-Session-Id: session-1",
          "Mcp-Protocol-Version: 2025-06-18",
          "Last-Event-Id: 7",
          `Content-Length: ${payload.length}`,
          "Connection: close",
          "",
          payload,
        ].join("\r\n");

        const received = yield* guestStream(socketPath, request);
        // The first event reaches the guest while the route still holds the rest of the stream.
        const head = yield* Stream.fromQueue(received).pipe(
          Stream.scan(
            () => "",
            (seen: string, chunk) => seen + chunk,
          ),
          Stream.takeUntil((seen) => seen.includes("data: first")),
          Stream.runLast,
        );
        yield* Deferred.succeed(release, undefined);
        const response =
          Option.getOrElse(head, () => "") +
          (yield* Stream.fromQueue(received).pipe(Stream.mkString));
        assert.equal(statusLine(response), "HTTP/1.1 200 OK");
        assert.include(response, "mcp-session-id: session-1");
        assert.include(body(response), "data: last");
        assert.notInclude(response, "host-mcp-token");

        const sent = yield* Queue.take(upstream.requests);
        assert.equal(sent.method, "POST");
        assert.equal(sent.body, payload);
        assert.equal(sent.headers.authorization, "Bearer host-mcp-token-1");
        assert.equal(sent.headers["mcp-session-id"], "session-1");
        assert.equal(sent.headers["mcp-protocol-version"], "2025-06-18");
        assert.equal(sent.headers["last-event-id"], "7");
        // It only shortens the list of tools.
        assert.equal(sent.headers["t3-tool-exposure"], "deferred");
        assert.equal(sent.headers.accept, "application/json, text/event-stream");
        for (const header of [
          "proxy-authorization",
          "host",
          "origin",
          "cookie",
          "t3-mode-limit",
          "x-forwarded-proto",
          "x-forwarded-host",
          "forwarded",
        ]) {
          assert.isUndefined(sent.headers[header], header);
        }

        yield* Ref.set(token, "Bearer host-mcp-token-2");
        yield* guestRequest(
          socketPath,
          "DELETE /mcp HTTP/1.1\r\nHost: mcp.t3.internal\r\nMcp-Session-Id: session-1\r\nConnection: close\r\n\r\n",
        );
        const deleted = yield* Queue.take(upstream.requests);
        assert.equal(deleted.method, "DELETE");
        assert.equal(deleted.headers.authorization, "Bearer host-mcp-token-2");
        assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("answers only T3's MCP endpoint on the MCP route, and only with a session", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeMcp(() => ({ status: 200, chunks: ["reached"] }));
      const session = yield* Ref.make(true);
      const { socketPath, blocked } = yield* startProxy({
        serveMcp: upstream.serveMcp,
        policy: () =>
          Effect.succeed({
            ...denyAll,
            mcp: () =>
              Ref.get(session).pipe(
                Effect.map((open) =>
                  open ? { authorization: "Bearer host-mcp-token" } : undefined,
                ),
              ),
          }),
      });

      for (const [method, target] of [
        ["GET", "/.well-known/oauth-protected-resource"],
        ["GET", "/.well-known/oauth-authorization-server/mcp"],
        ["POST", "/oauth/token"],
        ["GET", "/oauth/authorize"],
        ["POST", "/mcp/../oauth/register"],
        ["POST", "/mcp/%2e%2e/oauth/register"],
        ["POST", "/mcp%2f..%2foauth/register"],
        ["POST", "/mcp/up/github"],
        ["POST", "/api/attachments/upload/signed"],
        ["PUT", "/mcp"],
        ["OPTIONS", "/mcp"],
      ] as const) {
        const response = yield* guestRequest(
          socketPath,
          `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(statusLine(response), "HTTP/1.1 403 Forbidden", `${method} ${target}`);
        assert.include(body(response), "mcp.t3.internal only answers T3 Code's MCP endpoint");
        assert.deepEqual(yield* Queue.take(blocked), {
          threadId,
          hostname: "mcp.t3.internal",
          method,
        });
      }

      yield* Ref.set(session, false);
      const closed = yield* guestRequest(
        socketPath,
        "POST /mcp HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(closed), "HTTP/1.1 503 Service Unavailable");
      assert.isTrue(Option.isNone(yield* Queue.poll(upstream.requests)));
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("VmProxy user MCP route", () => {
  it.live(
    "hands a user MCP server's requests to its host bridge only while the thread may use it",
    () =>
      Effect.gen(function* () {
        const optedIn = yield* Ref.make(true);
        const asked: Array<{ readonly thread: string; readonly name: string }> = [];
        const served: Array<{ readonly method: string | undefined; readonly body: unknown }> = [];
        const holds: Array<boolean> = [];
        const { socketPath, blocked } = yield* startProxy(
          {
            policy: (thread) =>
              Effect.succeed({
                ...denyAll,
                userMcp: (name) =>
                  Effect.gen(function* () {
                    asked.push({ thread, name });
                    if (name !== "github" || !(yield* Ref.get(optedIn))) return undefined;
                    return ({ request, response, body: received }) =>
                      Effect.sync(() => {
                        served.push({ method: request.method, body: received });
                        response.writeHead(200, { "content-type": "application/json" });
                        response.end('{"bridged":true}');
                      });
                  }),
              }),
          },
          (held) => holds.push(held),
        );
        const request = (method: string, target: string, payload = "") =>
          guestRequest(
            socketPath,
            `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n${payload}`,
          );

        const ok = yield* request("POST", "http://mcp.t3.internal/servers/github", '{"id":1}');
        assert.equal(statusLine(ok), "HTTP/1.1 200 OK");
        assert.include(body(ok), "bridged");
        const deleted = yield* request("DELETE", "/servers/github");
        assert.equal(statusLine(deleted), "HTTP/1.1 200 OK");
        assert.deepEqual(served, [
          { method: "POST", body: { id: 1 } },
          { method: "DELETE", body: undefined },
        ]);
        // The thread is the connection's; the name is the path's.
        assert.deepEqual(asked, [
          { thread: threadId, name: "github" },
          { thread: threadId, name: "github" },
        ]);
        // Like T3's own MCP route, its open streams don't keep the VM from hibernating.
        assert.isFalse(holds.includes(true));

        const notJson = yield* request("POST", "/servers/github", "{");
        assert.equal(statusLine(notJson), "HTTP/1.1 400 Bad Request");

        // A server the thread hasn't opted in, and one turned off since, are refused like a host.
        yield* Ref.set(optedIn, false);
        for (const name of ["github", "slack"]) {
          const refused = yield* request("POST", `/servers/${name}`, "{}");
          assert.equal(statusLine(refused), "HTTP/1.1 403 Forbidden", name);
          assert.include(body(refused), `the MCP server ${name} is not available`);
          assert.deepEqual(yield* Queue.take(blocked), {
            threadId,
            hostname: "mcp.t3.internal",
            method: "POST",
          });
        }

        // Paths that aren't exactly one valid server name, and other methods, never reach a bridge.
        yield* Ref.set(optedIn, true);
        asked.length = 0;
        for (const [method, target] of [
          ["POST", "/servers/github/tools"],
          ["POST", "/servers/"],
          ["POST", "/servers"],
          ["POST", "/servers/GitHub"],
          ["POST", "/servers/1github"],
          ["POST", "/servers/git%2Fhub"],
          ["POST", "/servers/github%00"],
          ["POST", "/servers/github/"],
          ["POST", "/mcp/servers/github"],
          ["PUT", "/servers/github"],
          ["OPTIONS", "/servers/github"],
          ["PATCH", "/servers/github"],
        ] as const) {
          const refused = yield* request(method, target);
          assert.equal(statusLine(refused), "HTTP/1.1 403 Forbidden", `${method} ${target}`);
          assert.deepEqual(yield* Queue.take(blocked), {
            threadId,
            hostname: "mcp.t3.internal",
            method,
          });
        }
        assert.deepEqual(asked, []);
        assert.equal(served.length, 2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("counts a request as the thread of the VM it claims, and refuses any other claim", () =>
    Effect.gen(function* () {
      const member = ThreadId.make("subagent:with a/name:2");
      const { serveMcp, requests } = yield* fakeMcp(() => ({ status: 200, chunks: ["reached"] }));
      const { proxy, socketPath, blocked } = yield* startProxy({
        thread: (_, claim) =>
          Effect.succeed(claim === undefined ? threadId : claim === member ? member : undefined),
        serveMcp,
        policy: (thread) =>
          Effect.succeed({
            ...denyAll,
            mcp: () => Effect.succeed({ authorization: `Bearer ${thread}` }),
          }),
      });
      const ask = (
        claim: string | undefined,
        target: string,
        method = "GET",
        socket = socketPath,
      ) =>
        guestRequest(
          socket,
          [
            `${method} ${target} HTTP/1.1`,
            "Host: mcp.t3.internal",
            ...(claim === undefined ? [] : [`Proxy-Authorization: ${claim}`]),
            "Connection: close",
            "\r\n",
          ].join("\r\n"),
        );
      // As any HTTP client turns the guest's variable into a header.
      const { username, password } = new URL(vmGuestProxyEnv(member, vmId).HTTP_PROXY!);
      const claim = `Basic ${Buffer.from(`${decodeURIComponent(username)}:${password}`).toString("base64")}`;

      yield* ask(claim, "http://mcp.t3.internal/mcp");
      assert.equal((yield* Queue.take(requests)).headers.authorization, `Bearer ${member}`);
      yield* ask(claim, "example.com:443", "CONNECT");
      assert.equal((yield* Queue.take(blocked)).threadId, member);
      yield* ask(undefined, "http://mcp.t3.internal/mcp");
      assert.equal((yield* Queue.take(requests)).headers.authorization, `Bearer ${threadId}`);

      const outside = `Basic ${Buffer.from("thread-of-another-vm:t3").toString("base64")}`;
      for (const wrong of [outside, "Basic", "Bearer x"]) {
        assert.match(yield* ask(wrong, "http://mcp.t3.internal/mcp"), /^HTTP\/1\.1 403 /u);
        assert.match(yield* ask(wrong, "example.com:443", "CONNECT"), /^HTTP\/1\.1 403 /u);
      }
      assert.isTrue(Option.isNone(yield* Queue.poll(requests)));
      assert.isTrue(Option.isNone(yield* Queue.poll(blocked)));

      // A setup is the VM's, whoever it says it is.
      const setupSocket = yield* serveProxy(proxy, vmId, () => {}, true);
      for (const ignored of [claim, outside]) {
        yield* ask(ignored, "example.com:443", "CONNECT", setupSocket);
        assert.equal((yield* Queue.take(blocked)).threadId, threadId);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("opens to a login VM its own hosts, and a thread's tools for that thread's token", () =>
    Effect.gen(function* () {
      const { serveMcp, requests } = yield* fakeMcp(() => ({ status: 200, chunks: ["reached"] }));
      const worked: Array<string | undefined> = [];
      let lookups = 0;
      const { proxy, socketPath, blocked } = yield* startProxy({
        policy: (thread) =>
          Effect.succeed({
            ...denyAll,
            allowlist: ["thread.example"],
            mcp: () => Effect.succeed({ authorization: `Bearer ${thread}` }),
          }),
        serveMcp,
        lookup: () => Effect.succeed([{ address: PUBLIC_ADDRESS, family: 4 }]),
        login: (instanceId) =>
          instanceId !== "one"
            ? undefined
            : {
                hosts: ["login.example"],
                process: (authorization) => {
                  if (authorization === "Bearer broken") {
                    return { threadId, work: () => Effect.die("broken") };
                  }
                  // Its process ends while the proxy reads the body.
                  const ends = authorization === "Bearer ending" && (lookups += 1) === 1;
                  return authorization !== "Bearer token" && !ends
                    ? undefined
                    : {
                        threadId,
                        work: ({ request, response }) =>
                          Effect.sync(() => {
                            worked.push(request.headers.authorization);
                            response.end("worked");
                          }),
                      };
                },
              },
      });
      const login = yield* serveProxy(proxy, loginVmId("one"));
      const unknown = yield* serveProxy(proxy, loginVmId("other"));
      const ask = (socket: string, target: string, token: string, host = "mcp.t3.internal") =>
        guestRequest(
          socket,
          `POST ${target} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        );

      assert.include(yield* ask(login, "/work", "token"), "worked");
      // The token is for the proxy, not for what is behind it.
      assert.deepEqual(worked, [undefined]);
      assert.match(yield* ask(login, "/mcp", "token"), /^HTTP\/1\.1 200 /u);
      assert.equal((yield* Queue.take(requests)).headers.authorization, `Bearer ${threadId}`);

      assert.match(yield* ask(login, "/work", "broken"), /^HTTP\/1\.1 502 /u);
      for (const [socket, target, token, host] of [
        [login, "/work", "made-up"],
        [login, "/work", "ending"],
        [login, "/mcp", "made-up"],
        [unknown, "/work", "token"],
        [unknown, "/mcp", "token"],
        // A thread's VM, which is known by itself.
        [socketPath, "/work", "token"],
        [login, "/v1/messages", "token", "api.t3.internal"],
        [login, "/", "token", "git.t3.internal"],
        [login, "/", "token", "login.example"],
      ] as const) {
        const refused = yield* ask(socket, target, token, host);
        assert.match(refused, /^HTTP\/1\.1 403 /u, `${target} ${token} ${host}`);
      }
      assert.equal(worked.length, 1);
      assert.isTrue(Option.isNone(yield* Queue.poll(requests)));

      const connect = (socket: string, host: string) =>
        guestRequest(socket, `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      for (const [socket, host] of [
        [login, "thread.example"],
        [login, "mcp.t3.internal"],
        [unknown, "login.example"],
        [socketPath, "login.example"],
      ] as const) {
        assert.match(yield* connect(socket, host), /^HTTP\/1\.1 403 /u, host);
      }
      // Only what the thread's own VM was refused is for its user.
      const reported = yield* Queue.takeAll(blocked);
      assert.deepEqual(
        reported.map(({ hostname }) => hostname),
        ["mcp.t3.internal", "login.example"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses user MCP servers to a policy without them and to a project's setup", () =>
    Effect.gen(function* () {
      const { socketPath } = yield* startProxy();
      const refused = yield* guestRequest(
        socketPath,
        "POST /servers/github HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(refused), "HTTP/1.1 403 Forbidden");

      const proxy = yield* VmProxy.make({
        thread: ownThread,
        policy: () =>
          Effect.succeed({
            ...denyAll,
            userMcp: () =>
              Effect.succeed(({ response }) =>
                Effect.sync(() => {
                  response.writeHead(200);
                  response.end("bridged");
                }),
              ),
          }),
      });
      const setupSocket = yield* serveProxy(proxy, vmId, () => {}, true);
      const fromSetup = yield* guestRequest(
        setupSocket,
        "POST /servers/github HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(statusLine(fromSetup), "HTTP/1.1 403 Forbidden");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const THREAD_BRANCH = "t3/thread";
const HOST_PATH = process.env.PATH ?? "/usr/bin:/bin";

/**
 * A project repository on the host, and git as the guest runs it: through the proxy, by
 * `http_proxy` like the guest's `HTTP_PROXY`. Neither side reads the developer's git config.
 */
const gitFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-git-" });
  const home = path.join(root, "home");
  yield* fs.makeDirectory(home);
  const env = {
    PATH: HOST_PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...GIT_IDENTITY,
  };
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    runGit(cwd, args, env).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.die(new Error(`git ${args.join(" ")}: ${result.stderr}`)),
      ),
    );
  const project = path.join(root, "project");
  yield* git(root, "init", "-q", "-b", "main", project);
  yield* fs.writeFileString(path.join(project, "README.md"), "hello\n");
  yield* git(project, "add", "README.md");
  yield* git(project, "commit", "-q", "-m", "init");
  yield* git(project, "branch", THREAD_BRANCH);

  // The route's git logs its environment, except where it talks to a remote for the host, which alone may
  // hold the host's: the push records what a credential helper would read.
  const routeGitLog = path.join(root, "route-git-env");
  const realGit = yield* Effect.findFirst(
    HOST_PATH.split(":").map((directory) => path.join(directory, "git")),
    (candidate) => fs.exists(candidate),
  );
  const routeBin = path.join(root, "route-bin");
  yield* fs.makeDirectory(routeBin);
  yield* fs.writeFileString(
    path.join(routeBin, "git"),
    `#!/bin/sh\ncase " $* " in *" push "*) printf %s "$T3_TEST_HOST_CREDENTIAL" > '${root}/credential-seen' ;; *" fetch "*|*" ls-remote "*) ;; *) env >> '${routeGitLog}' ;; esac\nexec '${Option.getOrThrow(realGit)}' "$@"\n`,
  );
  yield* fs.chmod(path.join(routeBin, "git"), 0o755);

  const branch = yield* Ref.make<string | null>(THREAD_BRANCH);
  const allowlist = yield* Ref.make<ReadonlyArray<string>>([]);
  const credentials = yield* Ref.make<ReadonlyArray<VmProxy.VmHostCredential>>([]);
  const proxy = yield* VmProxy.make({
    thread: ownThread,
    policy: () =>
      Effect.all([Ref.get(branch), Ref.get(allowlist), Ref.get(credentials)]).pipe(
        Effect.map(([current, allowed, added]) => ({
          ...denyAll,
          allowlist: allowed,
          credentials: added,
          git: {
            workspaceRoot: project,
            branch: current,
            // The clone the tests work in, as the server asks the thread's VM.
            guestHasCommit: (commit) =>
              runGit(root, ["-C", "guest", "cat-file", "-e", `${commit}^{commit}`], env).pipe(
                Effect.map(({ exitCode }) => exitCode === 0),
              ),
          },
          setup: { projectId: "project", settings: { copy: [], run: "" } },
        })),
      ),
    hostEnv: {
      ...env,
      PATH: `${project}/bin:${routeBin}:${HOST_PATH}`,
      T3_TEST_HOST_CREDENTIAL: "host-only",
    },
  });
  const blocked = yield* Queue.unbounded<VmProxy.VmBlockedRequest>();
  yield* proxy.blocked.pipe(
    Stream.runForEach((event) => Queue.offer(blocked, event)),
    Effect.forkScoped({ startImmediately: true }),
  );
  const port = yield* serveProxyTcp(proxy, vmId);
  const guestEnv = { ...env, http_proxy: `http://127.0.0.1:${port}` };
  return {
    root,
    project,
    proxy,
    branch,
    allowlist,
    credentials,
    routeGitLog,
    blocked,
    socketPath: yield* serveProxy(proxy, vmId),
    git,
    guestEnv,
    guest: (cwd: string, ...args: ReadonlyArray<string>) => runGit(cwd, args, guestEnv),
  };
});

const refNames = (lsRemote: string) => lsRemote.split("\n").map((line) => line.split("\t")[1]);

describe("VmProxy git route", () => {
  it.live(
    "serves a project without an origin its own branches, never tags, stash or T3's own refs",
    () =>
      Effect.gen(function* () {
        const { root, project, blocked, socketPath, git, guest } = yield* gitFixture;
        yield* git(project, "update-ref", "refs/remotes/origin/main", "HEAD");
        yield* git(project, "tag", "v1");
        yield* git(project, "update-ref", "refs/t3code/handoff/h1/base", "HEAD");
        yield* git(project, "switch", "-q", "-c", "scratch");
        yield* git(project, "commit", "-q", "--allow-empty", "-m", "checkpoint only");
        const checkpoint = yield* git(project, "rev-parse", "HEAD");
        yield* git(project, "update-ref", "refs/t3/checkpoints/thread-a/turn/1", checkpoint);
        yield* git(project, "switch", "-q", "main");
        yield* git(project, "branch", "-q", "-D", "scratch");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/wip.txt`, "work in progress\n");
        yield* git(project, "stash", "-q", "--include-untracked");

        const advertised = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL);
        assert.equal(advertised.exitCode, 0, advertised.stderr);
        assert.deepEqual(refNames(advertised.stdout.trim()), [
          "HEAD",
          "refs/heads/main",
          "refs/heads/t3/thread",
          "refs/t3/start",
        ]);

        const cloned = yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
        assert.equal(cloned.exitCode, 0, cloned.stderr);
        assert.equal(yield* fs.readFileString(`${root}/guest/README.md`), "hello\n");
        // Hidden refs keep their objects out of reach too, even by id.
        const byId = yield* guest(`${root}/guest`, "fetch", "-q", "origin", checkpoint);
        assert.notEqual(byId.exitCode, 0);

        // The dumb protocol would serve the object store as files.
        for (const target of [
          "/project.git/HEAD",
          "/project.git/objects/info/packs",
          "/other.git/info/refs?service=git-upload-pack",
        ]) {
          const response = yield* guestRequest(
            socketPath,
            `GET ${target} HTTP/1.1\r\nHost: git.t3.internal\r\nConnection: close\r\n\r\n`,
          );
          assert.equal(statusLine(response), "HTTP/1.1 403 Forbidden", target);
          assert.deepEqual(yield* Queue.take(blocked), {
            threadId,
            hostname: "git.t3.internal",
            method: "GET",
          });
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("serves origin's branches, fetched by the host first, and none of the user's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, git, guest, branch } = yield* gitFixture;
      const bare = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", "-b", "main", bare);
      yield* git(
        project,
        "push",
        "-q",
        bare,
        "main",
        "main:gone",
        "main:shared",
        "main:refs/pull/7/head",
      );
      yield* git(project, "remote", "add", "origin", "../origin.git");
      // What the user keeps under refs/remotes/origin is theirs, on origin or not.
      yield* git(
        project,
        "config",
        "--add",
        "remote.origin.fetch",
        "+refs/pull/*/head:refs/remotes/origin/pr/*",
      );
      yield* git(project, "fetch", "-q", "origin");
      const tracked = git(project, "for-each-ref", "refs/remotes");
      const trackedBefore = yield* tracked;
      yield* git(bare, "branch", "-D", "gone");
      // A refspec that would let a fetch overwrite the user's own branches.
      yield* git(
        project,
        "config",
        "--replace-all",
        "remote.origin.fetch",
        "+refs/heads/*:refs/heads/*",
      );
      const hooksRan = `${root}/hooks-ran`;
      yield* fs.writeFileString(
        `${project}/.git/hooks/reference-transaction`,
        `#!/bin/sh\necho ran >> ${hooksRan}\n`,
      );
      yield* fs.chmod(`${project}/.git/hooks/reference-transaction`, 0o755);

      yield* git(root, "clone", "-q", bare, "colleague");
      yield* git(`${root}/colleague`, "commit", "-q", "--allow-empty", "-m", "newer on origin");
      yield* git(`${root}/colleague`, "push", "-q", "origin", "main", "main:shared");
      const newest = yield* git(bare, "rev-parse", "main");
      const start = yield* git(project, "rev-parse", "main");
      yield* git(project, "commit", "-q", "--allow-empty", "-m", "unpushed on the host");
      const unpushed = yield* git(project, "rev-parse", "main");
      // The thread's branch isn't on origin yet; another thread's start is none of its business.
      yield* git(project, "update-ref", vmStartRef(vmId, THREAD_BRANCH), start);
      const other = vmStartRef(VmId.make("another-thread"), THREAD_BRANCH);
      yield* git(project, "update-ref", other, unpushed);
      yield* fs.remove(hooksRan, { force: true });

      const listed = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL);
      assert.equal(
        listed.stdout,
        [
          `${newest}\tHEAD`,
          `${newest}\trefs/heads/main`,
          `${newest}\trefs/heads/shared`,
          `${start}\trefs/t3/start`,
          "",
        ].join("\n"),
      );
      const cloned = yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      assert.equal(cloned.exitCode, 0, cloned.stderr);
      const work = `${root}/guest`;
      const head = yield* guest(work, "rev-parse", "HEAD");
      assert.equal(head.stdout.trim(), newest);
      const byId = yield* guest(work, "fetch", "-q", "origin", unpushed);
      assert.notEqual(byId.exitCode, 0);

      // Within the interval of the last fetch, which didn't see it.
      yield* git(bare, "branch", "just-pushed", "main");
      yield* Ref.set(branch, "just-pushed");
      const pushed = yield* guest(
        root,
        "ls-remote",
        VmProxy.VM_GIT_REMOTE_URL,
        "refs/heads/just-pushed",
      );
      assert.equal(pushed.stdout, `${newest}\trefs/heads/just-pushed\n`);

      assert.equal(yield* git(project, "rev-parse", "main"), unpushed);
      assert.equal(yield* git(project, "rev-parse", `${mirrorPrefix("origin")}main`), newest);
      assert.equal(yield* tracked, trackedBefore);
      assert.isFalse(yield* fs.exists(hooksRan));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("serves the last fetched default branch when origin can't or mustn't be reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, git, guest } = yield* gitFixture;
      const fetched = yield* git(project, "rev-parse", "main");
      yield* git(project, "remote", "add", "origin", "ssh://example.invalid/app.git");
      yield* git(project, "update-ref", "refs/remotes/origin/main", fetched);
      yield* git(project, "commit", "-q", "--allow-empty", "-m", "unpushed on the host");

      // The user's own config names a file that a push can change.
      yield* fs.writeFileString(`${project}/ssh`, `#!/bin/sh\ntouch '${root}/ran'\n`);
      yield* fs.chmod(`${project}/ssh`, 0o755);
      yield* git(project, "config", "--global", "core.sshCommand", `${project}/ssh`);
      const listed = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/heads/main");
      assert.equal(listed.stdout, `${fetched}\trefs/heads/main\n`);
      assert.isFalse(yield* fs.exists(`${root}/ran`));
      yield* git(project, "config", "--global", "--unset", "core.sshCommand");

      yield* git(project, "remote", "set-url", "origin", `${root}/gone.git`);
      const cloned = yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      assert.equal(cloned.exitCode, 0, cloned.stderr);
      assert.notInclude(cloned.stderr, root);
      const head = yield* guest(`${root}/guest`, "rev-parse", "origin/main");
      assert.equal(head.stdout.trim(), fetched);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "lands a push on its remote, which the project then records, or on neither, saying why",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // A relative URL means the same to the host's push as to a `git push` in the project.
        for (const origin of [
          "bare repository",
          "relative path",
          "push default",
          "unreachable",
          "refused by its server",
          "refused by the host",
          "none",
        ] as const) {
          yield* Effect.gen(function* () {
            const { root, project, routeGitLog, git, guest } = yield* gitFixture;
            const bare = `${root}/origin.git`;
            const upstream =
              origin === "bare repository" ||
              origin === "relative path" ||
              origin === "push default";
            const failing =
              origin === "unreachable" ||
              origin === "refused by its server" ||
              origin === "refused by the host";
            const remote = origin === "push default" ? "fork" : "origin";
            if (upstream) {
              yield* git(root, "init", "-q", "--bare", bare);
              yield* git(project, "push", "-q", bare, "main", THREAD_BRANCH);
              // A remote on this computer has hooks too, which Git starts below the push.
              yield* fs.writeFileString(
                `${bare}/hooks/pre-receive`,
                `#!/bin/sh\necho ran >> ${root}/config-hooks-ran\n`,
              );
              yield* fs.chmod(`${bare}/hooks/pre-receive`, 0o755);
            }
            if (origin === "refused by the host") {
              yield* git(root, "init", "-q", "--bare", bare);
              yield* git(project, "push", "-q", bare, "main", THREAD_BRANCH);
              yield* git(bare, "config", "filter.own.clean", `${project}/clean`);
            }
            if (origin === "refused by its server") {
              yield* git(root, "init", "-q", "--bare", bare);
              yield* git(project, "push", "-q", bare, "main", THREAD_BRANCH);
              yield* fs.writeFileString(
                `${bare}/hooks/pre-receive`,
                "#!/bin/sh\necho 'GH013: rule violations, see https://user:url-token@example.com/rules' >&2\nexit 1\n",
              );
              yield* fs.chmod(`${bare}/hooks/pre-receive`, 0o755);
              yield* fs.writeFileString(
                `${root}/server`,
                `#!/bin/sh\ncase $* in *upload-pack*) exit 1 ;; esac\nexec git receive-pack '${bare}'\n`,
              );
              yield* fs.chmod(`${root}/server`, 0o755);
              yield* git(project, "config", "core.sshCommand", `${root}/server`);
            }
            // Whatever the user's own pushes take along stays on the host.
            yield* git(project, "config", "--global", "push.followTags", "true");
            yield* git(project, "tag", "-a", "-m", "unpushed", "private", "main");
            const start = yield* git(project, "rev-parse", "main");
            if (origin !== "none") {
              for (const name of ["main", THREAD_BRANCH]) {
                yield* git(project, "update-ref", `refs/remotes/origin/${name}`, start);
              }
            }
            // The repository's own config-defined hooks never run on a guest's push.
            const hooksRan = `${root}/config-hooks-ran`;
            yield* git(project, "config", "hook.on-push.command", `echo ran >> ${hooksRan}`);
            for (const event of [
              "pre-receive",
              "update",
              "reference-transaction",
              "post-receive",
              "post-update",
            ]) {
              yield* git(project, "config", "--add", "hook.on-push.event", event);
            }
            if (origin !== "none") {
              yield* git(
                project,
                "remote",
                "add",
                "origin",
                origin === "unreachable" || origin === "push default"
                  ? `${root}/gone.git`
                  : origin === "refused by its server"
                    ? "git@example.invalid:owner/repo.git"
                    : origin === "relative path"
                      ? "../origin.git"
                      : bare,
              );
            }
            if (origin === "push default") {
              yield* git(project, "remote", "add", "fork", bare);
              yield* git(project, "config", "remote.pushDefault", "fork");
            }

            yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
            const work = `${root}/guest`;
            yield* guest(work, "switch", "-q", THREAD_BRANCH);
            yield* fs.writeFileString(`${work}/change.txt`, "from the guest\n");
            yield* guest(work, "add", "change.txt");
            yield* guest(work, "commit", "-q", "-m", "guest change");
            const pushed = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();

            const refsBefore = yield* git(project, "for-each-ref");
            const push = yield* guest(work, "push", "origin", THREAD_BRANCH);
            assert.equal(push.exitCode === 0, !failing, push.stderr);
            assert.equal(
              yield* git(project, "rev-parse", `refs/heads/${THREAD_BRANCH}`),
              origin === "none" ? pushed : start,
            );
            if (failing) {
              assert.equal(yield* git(project, "for-each-ref"), refsBefore);
              const stored = yield* runGit(project, ["cat-file", "-e", pushed], {
                PATH: HOST_PATH,
              });
              assert.notEqual(stored.exitCode, 0);
              assert.include(push.stderr, "git push --force -o local-only");
            }
            if (upstream) {
              assert.equal(
                yield* git(project, "rev-parse", `refs/remotes/${remote}/${THREAD_BRANCH}`),
                pushed,
              );
              assert.include(push.stderr, `remote: T3 Code pushed ${THREAD_BRANCH} to ${remote}.`);
              assert.equal(yield* git(bare, "rev-parse", `refs/heads/${THREAD_BRANCH}`), pushed);
              assert.equal(yield* git(bare, "for-each-ref", "refs/tags"), "");
              assert.equal(yield* fs.readFileString(`${root}/credential-seen`), "host-only");
            } else if (origin === "unreachable") {
              assert.include(
                push.stderr,
                `remote: T3 Code could not push ${THREAD_BRANCH} to origin, so it refused this push. The remote repository doesn't exist, or the host's Git account can't see it.`,
              );
            } else if (origin === "refused by its server") {
              assert.include(push.stderr, "refused this push. The remote rejected it.");
              assert.include(
                push.stderr,
                "remote: origin says: GH013: rule violations, see https://example.com/rules",
              );
              assert.notInclude(push.stderr, "url-token");
            } else if (origin === "refused by the host") {
              assert.include(
                push.stderr,
                `remote: T3 Code did not push ${THREAD_BRANCH} to origin, so it refused this push. origin is a repository on the host whose Git config could run a project's files.`,
              );
            } else {
              assert.include(
                push.stderr,
                `T3 Code updated ${THREAD_BRANCH} in the project's repository on the host, which has no remote.`,
              );
            }
            assert.notInclude(push.stderr, "host-only");
            const routeEnv = yield* fs.readFileString(routeGitLog);
            assert.include(routeEnv, "QUERY_STRING=");
            assert.notInclude(routeEnv, "host-only");
            // Git's upstream output names origin's URL and the host's paths.
            assert.notInclude(push.stderr, root);
            assert.isFalse(yield* fs.exists(hooksRan));
          }).pipe(Effect.scoped);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("sends a pull request's branch only to the head recorded for it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, branch, git, guest } = yield* gitFixture;
      for (const remote of ["origin", "octocat"]) {
        yield* git(root, "init", "-q", "--bare", `${root}/${remote}.git`);
        yield* git(project, "remote", "add", remote, `../${remote}.git`);
      }
      yield* git(project, "push", "-q", "octocat", "main:patch-1");
      yield* git(project, "fetch", "-q", "octocat");
      // Only the pull request's own remote is on this computer: origin has nothing to run.
      yield* git(project, "remote", "set-url", "origin", "https://example.invalid/owner/repo.git");
      const hook = `${root}/octocat.git/hooks/pre-receive`;
      yield* fs.writeFileString(hook, `#!/bin/sh\ntouch '${root}/hook-ran'\n`);
      yield* fs.chmod(hook, 0o755);
      // As preparing the pull request leaves it. The three below have no recorded head.
      const prepared = "t3code/pr-42/patch-1";
      yield* git(project, "branch", prepared, "main");
      yield* git(project, "branch", "-q", "-u", "octocat/patch-1", prepared);
      yield* git(
        project,
        "config",
        `branch.${prepared}.t3-push-target`,
        "octocat refs/heads/patch-1",
      );
      yield* git(project, "config", "branch.marked.t3-pull-request", "https://example.com/pr/1");
      yield* git(project, "config", "branch.main-pr.t3-push-target", "default-branch");

      yield* Ref.set(branch, prepared);
      yield* guest(root, "clone", "-q", "-b", prepared, VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* guest(work, "commit", "-q", "--allow-empty", "-m", "guest change");
      const change = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
      const push = (name: string) => guest(work, "push", "origin", `HEAD:refs/heads/${name}`);

      const before = yield* git(`${root}/octocat.git`, "rev-parse", "patch-1");
      for (const [name, reason] of [
        ["t3code/pr-43/patch-1", "no record of where that request takes commits"],
        ["marked", "no record of where that request takes commits"],
        ["main-pr", "T3 Code doesn't push to that"],
      ] as const) {
        const refused = yield* push(name);
        assert.notEqual(refused.exitCode, 0, name);
        assert.include(refused.stderr, reason);
      }
      assert.equal(yield* git(`${root}/octocat.git`, "rev-parse", "patch-1"), before);

      yield* git(`${root}/octocat.git`, "config", "filter.own.clean", `${project}/clean`);
      const unsafe = yield* push(prepared);
      assert.notEqual(unsafe.exitCode, 0);
      assert.include(
        unsafe.stderr,
        `T3 Code did not push ${prepared} to patch-1 on octocat, so it refused this push. octocat is a repository on the host`,
      );
      assert.equal(yield* git(`${root}/octocat.git`, "rev-parse", "patch-1"), before);
      yield* git(`${root}/octocat.git`, "config", "--unset", "filter.own.clean");

      const pushed = yield* push(prepared);
      assert.equal(pushed.exitCode, 0, pushed.stderr);
      assert.include(pushed.stderr, `T3 Code pushed ${prepared} to patch-1 on octocat.`);
      assert.equal(yield* git(`${root}/octocat.git`, "rev-parse", "patch-1"), change);
      assert.equal(yield* git(project, "rev-parse", "octocat/patch-1"), change);
      assert.equal(yield* git(project, "rev-parse", prepared), before);
      assert.equal(yield* git(`${root}/origin.git`, "for-each-ref"), "");
      assert.isFalse(yield* fs.exists(`${root}/hook-ran`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "refuses other refs, deletes, malformed objects and a branch the user has checked out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, project, git, guest } = yield* gitFixture;
        const refsBefore = yield* git(project, "for-each-ref", "--format=%(refname) %(objectname)");
        yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
        const work = `${root}/guest`;
        yield* guest(work, "switch", "-q", THREAD_BRANCH);
        yield* guest(work, "commit", "-q", "--allow-empty", "-m", "guest change");
        const tree = (yield* guest(work, "rev-parse", "HEAD^{tree}")).stdout.trim();
        const parent = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
        yield* fs.writeFileString(
          `${root}/malformed`,
          `tree ${tree}\nparent ${parent}\nauthor A <a@b> not-a-date +0000\ncommitter A <a@b> 1 +0000\n\nmalformed\n`,
        );
        const malformed = (yield* guest(
          work,
          "hash-object",
          "-t",
          "commit",
          "-w",
          "--literally",
          `${root}/malformed`,
        )).stdout.trim();
        for (const [refspec, message] of [
          ["HEAD:refs/heads/main", "main is checked out in the project folder"],
          ["HEAD:refs/heads/main/sub", "there is a branch main, so Git can't have one"],
          ["HEAD:refs/tags/v1", "refs/tags/v1: a VM thread can only push branches."],
          ["HEAD:refs/t3/checkpoints/x/turn/1", "a VM thread can only push branches."],
          [`:refs/heads/${THREAD_BRANCH}`, "a VM thread cannot delete branches."],
          [`${malformed}:refs/heads/${THREAD_BRANCH}`, "badDate"],
        ] as const) {
          const push = yield* guest(work, "push", "origin", refspec);
          assert.notEqual(push.exitCode, 0, refspec);
          assert.include(push.stderr, message, refspec);
        }

        const several = yield* guest(work, "push", "origin", "HEAD:one", "HEAD:two");
        assert.notEqual(several.exitCode, 0);
        assert.include(several.stderr, "T3 Code takes one branch per push from a VM.");

        yield* git(project, "worktree", "add", "-q", `${root}/host-checkout`, THREAD_BRANCH);
        const checkedOut = yield* guest(work, "push", "origin", THREAD_BRANCH);
        assert.notEqual(checkedOut.exitCode, 0);
        assert.include(
          checkedOut.stderr,
          `${THREAD_BRANCH} is checked out in the project folder or another work tree on the host.`,
        );
        yield* git(project, "worktree", "remove", `${root}/host-checkout`);

        // The user switches to the branch right after the route looked, as while a push comes in.
        const shim = `${root}/route-bin/git`;
        yield* fs.writeFileString(
          `${shim}-new`,
          (yield* fs.readFileString(shim)).replace(
            /\nexec ('.*') "\$@"\n$/u,
            `\ncase " $* " in *" worktree "*) [ -e '${root}/switched' ] || { $1 "$@"; : > '${root}/switched'; env -u GIT_DIR $1 -C '${project}' switch -q ${THREAD_BRANCH}; exit; } ;; esac\nexec $1 "$@"\n`,
          ),
        );
        yield* fs.chmod(`${shim}-new`, 0o755);
        yield* fs.rename(`${shim}-new`, shim);
        const switched = yield* guest(work, "push", "origin", THREAD_BRANCH);
        assert.isTrue(yield* fs.exists(`${root}/switched`));
        assert.notEqual(switched.exitCode, 0);
        assert.include(switched.stderr, `${THREAD_BRANCH} is checked out in the project folder`);

        assert.equal(
          yield* git(project, "for-each-ref", "--format=%(refname) %(objectname)"),
          refsBefore,
        );
        // Refused objects never reach the project's object store.
        const stored = yield* runGit(project, ["cat-file", "-e", malformed], { PATH: HOST_PATH });
        assert.notEqual(stored.exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("rewrites a branch only where its remote has nothing the guest hasn't fetched", () =>
    Effect.gen(function* () {
      for (const origin of [true, false]) {
        yield* Effect.gen(function* () {
          const { root, project, git, guest } = yield* gitFixture;
          // Whoever else moves the branch does so on what the guest pushes to in the end.
          const remote = origin ? `${root}/origin.git` : project;
          if (origin) {
            yield* git(root, "init", "-q", "--bare", "-b", "main", remote);
            yield* git(project, "remote", "add", "origin", remote);
            yield* git(project, "push", "-q", "origin", "main", THREAD_BRANCH);
          }
          yield* guest(
            root,
            "clone",
            "-q",
            "-b",
            THREAD_BRANCH,
            VmProxy.VM_GIT_REMOTE_URL,
            "guest",
          );
          const work = `${root}/guest`;
          const rewrite = (message: string) =>
            guest(work, "commit", "-q", "--amend", "--allow-empty", "-m", message);
          const push = (branch: string) =>
            guest(work, "push", "--force", "origin", `HEAD:refs/heads/${branch}`);
          const tip = (branch: string) => git(remote, "rev-parse", `refs/heads/${branch}`);
          const othersCommit = (branch: string, message: string) =>
            Effect.gen(function* () {
              const commit = yield* git(remote, "commit-tree", "main^{tree}", "-m", message);
              yield* git(remote, "update-ref", `refs/heads/${branch}`, commit);
              return commit;
            });

          yield* rewrite("rebased");
          const rebased = yield* push(THREAD_BRANCH);
          assert.equal(rebased.exitCode, 0, rebased.stderr);
          assert.equal(
            yield* tip(THREAD_BRANCH),
            (yield* guest(work, "rev-parse", "HEAD")).stdout.trim(),
          );

          yield* rewrite("rebased again");
          const others = yield* othersCommit(THREAD_BRANCH, "someone else's");
          const unseen = yield* push(THREAD_BRANCH);
          assert.notEqual(unseen.exitCode, 0);
          assert.include(unseen.stderr, "Run git fetch origin");
          assert.equal(yield* tip(THREAD_BRANCH), others);
          if (origin) {
            // The host knowing the commit is not the guest having it.
            yield* git(project, "fetch", "-q", "origin");
            assert.notEqual((yield* push(THREAD_BRANCH)).exitCode, 0);
            assert.equal(yield* tip(THREAD_BRANCH), others);
            // A branch nobody has fetched here is no new one.
            const fresh = yield* othersCommit("fresh", "someone else's branch");
            const taken = yield* push("fresh");
            assert.notEqual(taken.exitCode, 0);
            assert.include(taken.stderr, "isn't what this VM last fetched");
            assert.equal(yield* tip("fresh"), fresh);
          }

          yield* guest(work, "fetch", "-q", "origin");
          const decided = yield* push(THREAD_BRANCH);
          assert.equal(decided.exitCode, 0, decided.stderr);
          assert.equal(
            yield* tip(THREAD_BRANCH),
            (yield* guest(work, "rev-parse", "HEAD")).stdout.trim(),
          );
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("serves the project folder's own commit and files to one VM, until it pushes", () =>
    Effect.gen(function* () {
      const { root, project, proxy, git, guest, guestEnv, branch } = yield* gitFixture;
      const bare = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", "-b", "main", bare);
      yield* git(project, "remote", "add", "origin", bare);
      yield* git(project, "push", "-q", "origin", "main");
      yield* git(project, "commit", "-q", "--allow-empty", "-m", "unpushed");
      const start = yield* git(project, "rev-parse", "main");
      const files = yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "files");
      const other = VmId.make("another-thread");
      yield* git(project, "update-ref", vmStartRef(vmId, THREAD_BRANCH), start);
      yield* git(project, "update-ref", vmUncommittedRef(vmId, THREAD_BRANCH), files);
      const sent = yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "sent");
      yield* git(project, "update-ref", vmFilesRef(vmId, "f10/a-task"), sent);
      const own = (yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/*")).stdout;
      assert.equal(
        own,
        `${sent}\trefs/t3/files/f10/a-task\n${start}\trefs/t3/start\n${files}\trefs/t3/uncommitted\n`,
      );

      const otherPort = yield* serveProxyTcp(proxy, other);
      const others = { ...guestEnv, http_proxy: `http://127.0.0.1:${otherPort}` };
      const listed = yield* runGit(root, ["ls-remote", VmProxy.VM_GIT_REMOTE_URL], others);
      assert.equal(listed.exitCode, 0, listed.stderr);
      assert.notInclude(listed.stdout, start);
      assert.notInclude(listed.stdout, files);
      assert.notInclude(listed.stdout, sent);
      yield* runGit(root, ["clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "other"], others);
      for (const commit of [start, files, sent]) {
        const args = ["fetch", "-q", "origin", commit];
        const fetched = yield* runGit(`${root}/other`, args, others);
        assert.notEqual(fetched.exitCode, 0, "another VM fetched it by id");
      }
      // Nor does what threads share have the files.
      const repository = yield* proxy.repository(vmId);
      const shared = yield* Effect.scoped(
        Effect.flatMap(repository!.served, (served) =>
          git(served!.directory, "for-each-ref", "--format=%(objectname)"),
        ),
      );
      assert.notInclude(shared, files);
      assert.notInclude(shared, sent);

      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* guest(work, "fetch", "-q", "origin", "+refs/t3/*:refs/t3/*");
      yield* guest(work, "switch", "-q", "-c", THREAD_BRANCH, "refs/t3/start");
      yield* guest(work, "commit", "-q", "--allow-empty", "-m", "of the agent");
      const pushed = yield* guest(work, "push", "origin", THREAD_BRANCH);
      assert.equal(pushed.exitCode, 0, pushed.stderr);
      assert.equal(
        yield* git(bare, "log", "--format=%s", `main..${THREAD_BRANCH}`),
        "of the agent\nunpushed",
      );
      const left = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/*");
      assert.notInclude(left.stdout, "refs/t3/uncommitted");
      // Another branch of the thread's never had them.
      yield* Ref.set(branch, "other");
      const elsewhere = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL);
      assert.notInclude(elsewhere.stdout, files);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a local-only push for its thread alone, until the branch is pushed", () =>
    Effect.gen(function* () {
      const { root, project, git, guest } = yield* gitFixture;
      const bare = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", "-b", "main", bare);
      yield* git(project, "push", "-q", bare, "main");
      yield* git(project, "remote", "add", "origin", bare);
      yield* git(project, "fetch", "-q", "origin");
      yield* git(project, "remote", "set-url", "origin", `${root}/offline.git`);
      yield* git(project, "update-ref", vmStartRef(vmId, THREAD_BRANCH), "main");
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* guest(work, "switch", "-q", "-c", THREAD_BRANCH);
      yield* guest(work, "commit", "-q", "--allow-empty", "-m", "offline work");
      const commit = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
      const userRefs = git(project, "for-each-ref", "refs/heads", "refs/remotes");
      const before = yield* userRefs;

      const saved = yield* guest(work, "push", "-o", "local-only", "origin", THREAD_BRANCH);
      assert.equal(saved.exitCode, 0, saved.stderr);
      assert.include(saved.stderr, "It isn't pushed anywhere.");
      assert.equal(yield* userRefs, before);
      const threadRefs = git(project, "for-each-ref", "--format=%(refname)", "refs/t3/vm");
      const saveRef = vmLocalOnlyRef(vmId, THREAD_BRANCH);
      assert.include(yield* threadRefs, saveRef);
      // A new VM starts from it; a clone or fetch doesn't take it for a branch.
      const listed = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/*");
      assert.equal(
        listed.stdout,
        `${commit}\trefs/t3/local-only/${THREAD_BRANCH}\n${commit}\trefs/t3/start\n`,
      );
      yield* guest(work, "fetch", "-q", "--prune", "origin");
      const fetched = yield* guest(work, "for-each-ref", "--format=%(refname)", "refs/remotes");
      assert.notInclude(fetched.stdout, THREAD_BRANCH);

      yield* git(project, "remote", "set-url", "origin", bare);
      const pushed = yield* guest(work, "push", "origin", THREAD_BRANCH);
      assert.equal(pushed.exitCode, 0, pushed.stderr);
      assert.equal(yield* git(bare, "rev-parse", THREAD_BRANCH), commit);
      assert.notInclude(yield* threadRefs, saveRef);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "starts a new VM where its thread left the branch, whatever happened to it on origin",
    () =>
      Effect.gen(function* () {
        const { root, project, git, guest } = yield* gitFixture;
        const bare = `${root}/origin.git`;
        yield* git(root, "init", "-q", "--bare", "-b", "main", bare);
        yield* git(project, "remote", "add", "origin", bare);
        yield* git(project, "push", "-q", "origin", "main");
        const first = yield* git(project, "rev-parse", "main");
        yield* git(project, "update-ref", vmStartRef(vmId, THREAD_BRANCH), first);
        const start = guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/start").pipe(
          Effect.map(({ stdout }) => stdout.split("\t")[0]),
        );
        // Someone took the name before the thread's first push.
        yield* git(project, "push", "-q", "origin", `main:refs/heads/${THREAD_BRANCH}`);
        const others = yield* git(bare, "commit-tree", "main^{tree}", "-m", "someone else's");
        yield* git(bare, "update-ref", `refs/heads/${THREAD_BRANCH}`, others);
        assert.equal(yield* start, first);
        yield* git(bare, "update-ref", "-d", `refs/heads/${THREAD_BRANCH}`);

        yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
        const work = `${root}/guest`;
        const commit = Effect.fnUntraced(function* (message: string) {
          yield* guest(work, "commit", "-q", "--allow-empty", "-m", message);
          return (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
        });
        const push = (...options: ReadonlyArray<string>) =>
          guest(work, "push", "--force", ...options, "origin", `HEAD:refs/heads/${THREAD_BRANCH}`);
        const pushed = yield* commit("pushed");
        const landed = yield* push();
        assert.equal(landed.exitCode, 0, landed.stderr);
        yield* git(bare, "update-ref", "-d", `refs/heads/${THREAD_BRANCH}`);
        assert.equal(yield* start, pushed);

        // A save is newer than the push before it, but not than one after it.
        const saved = yield* commit("saved");
        yield* push("-o", "local-only");
        yield* push("-o", "local-only");
        assert.equal(yield* start, saved);
        yield* guest(work, "reset", "-q", "--hard", first);
        const rewritten = yield* commit("without the save");
        const passed = yield* push();
        assert.equal(passed.exitCode, 0, passed.stderr);
        assert.include(passed.stderr, `git fetch origin refs/t3/local-only/${THREAD_BRANCH}`);
        assert.equal(yield* start, rewritten);
        const saveRef = vmLocalOnlyRef(vmId, THREAD_BRANCH);
        assert.equal(yield* git(project, "rev-parse", saveRef), saved);

        // A VM made since doesn't have the save, so it can't replace it unseen.
        yield* git(root, "clone", "-q", "--no-local", "-b", THREAD_BRANCH, bare, "second");
        yield* git(root, "-C", "guest", "remote", "remove", "origin");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.rename(work, `${root}/deleted`);
        yield* fs.rename(`${root}/second`, work);
        yield* git(work, "remote", "set-url", "origin", VmProxy.VM_GIT_REMOTE_URL);
        yield* commit("another save");
        const unseen = yield* push("-o", "local-only");
        assert.notEqual(unseen.exitCode, 0);
        assert.include(unseen.stderr, "has commits this VM doesn't have");
        assert.equal(yield* git(project, "rev-parse", saveRef), saved);
        yield* guest(work, "fetch", "-q", "origin", `refs/t3/local-only/${THREAD_BRANCH}`);
        yield* guest(work, "reset", "-q", "--hard", "FETCH_HEAD");
        const contained = yield* push();
        assert.equal(contained.exitCode, 0, contained.stderr);
        assert.equal(yield* git(project, "for-each-ref", saveRef), "");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("starts a new VM on what its thread pushed once that branch is gone", () =>
    Effect.gen(function* () {
      const prepared = "t3code/pr-7/patch";
      for (const [name, head] of [
        [prepared, "patch"],
        [THREAD_BRANCH, THREAD_BRANCH],
      ] as const) {
        yield* Effect.gen(function* () {
          const { root, project, git, guest, branch } = yield* gitFixture;
          yield* Ref.set(branch, name);
          for (const remote of ["origin", "fork"]) {
            yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/${remote}.git`);
            yield* git(project, "remote", "add", remote, `${root}/${remote}.git`);
            yield* git(project, "push", "-q", remote, "main");
          }
          if (name === prepared) {
            yield* git(project, "push", "-q", "fork", `main:${head}`);
            yield* git(project, "update-ref", pullRequestHeadRef(name), "main");
            yield* git(
              project,
              "config",
              `branch.${name}.t3-push-target`,
              `fork refs/heads/${head}`,
            );
          } else {
            yield* git(project, "update-ref", vmStartRef(vmId, name), "main");
            yield* git(project, "config", "remote.pushDefault", "fork");
          }
          yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
          const work = `${root}/guest`;
          yield* guest(work, "commit", "-q", "--allow-empty", "-m", "work");
          const pushed = yield* guest(work, "push", "origin", `HEAD:refs/heads/${name}`);
          assert.equal(pushed.exitCode, 0, pushed.stderr);
          yield* git(`${root}/fork.git`, "update-ref", "-d", `refs/heads/${head}`);
          // Another of its name, which isn't the thread's.
          yield* git(project, "push", "-q", "origin", `main:refs/heads/${name}`);
          const start = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/start");
          const commit = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
          assert.equal(start.stdout, `${commit}\trefs/t3/start\n`, name);
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("serves no two branches one repository couldn't have, and the thread's own first", () =>
    Effect.gen(function* () {
      const { root, project, git, guest, branch } = yield* gitFixture;
      const [origin, fork] = [`${root}/origin.git`, `${root}/fork.git`];
      for (const repository of [origin, fork]) {
        yield* git(root, "init", "-q", "--bare", "-b", "main", repository);
      }
      yield* git(project, "remote", "add", "origin", origin);
      yield* git(project, "remote", "add", "fork", fork);
      yield* git(project, "config", "remote.pushDefault", "fork");
      yield* git(project, "push", "-q", "origin", "main", "main:dev/x", "main:fix/a");
      yield* git(project, "push", "-q", "fork", "main", "main:dev");
      yield* git(project, "update-ref", pullRequestHeadRef("fix"), "main");
      yield* git(project, "update-ref", vmStartRef(vmId, THREAD_BRANCH), "main");
      let clones = 0;
      // As a new VM does.
      const fetched = Effect.gen(function* () {
        const clone = `${root}/clone-${++clones}`;
        yield* git(root, "init", "-q", clone);
        const { exitCode, stderr } = yield* guest(
          clone,
          "fetch",
          "-q",
          VmProxy.VM_GIT_REMOTE_URL,
          "+refs/heads/*:refs/*",
          "+refs/t3/start:refs/t3/start",
        );
        assert.equal(exitCode, 0, stderr);
        return (yield* git(clone, "for-each-ref", "--format=%(refname)")).split("\n");
      });
      assert.deepEqual(yield* fetched, ["refs/dev/x", "refs/fix/a", "refs/main", "refs/t3/start"]);

      yield* Ref.set(branch, "dev");
      assert.deepEqual(yield* fetched, ["refs/dev", "refs/fix/a", "refs/main", "refs/t3/start"]);
      yield* git(root, "clone", "-q", fork, "guest");
      yield* git(`${root}/guest`, "commit", "-q", "--allow-empty", "-m", "work");
      const work = yield* git(`${root}/guest`, "rev-parse", "HEAD");
      const push = guest(`${root}/guest`, "push", VmProxy.VM_GIT_REMOTE_URL, "HEAD:refs/heads/dev");
      const pushed = yield* push;
      assert.equal(pushed.exitCode, 0, pushed.stderr);

      // Gone there, with another in its way: the work is where the VM starts, and nowhere else.
      yield* git(fork, "branch", "-D", "dev");
      yield* git(fork, "branch", "dev/y", "main");
      assert.deepEqual(yield* fetched, [
        "refs/dev/x",
        "refs/dev/y",
        "refs/fix/a",
        "refs/main",
        "refs/t3/start",
      ]);
      assert.equal(yield* git(`${root}/clone-${clones}`, "rev-parse", "refs/t3/start"), work);
      assert.include((yield* push).stderr, "there is a branch dev/");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("takes the shared setup from the project's own default branch, never a fork's", () =>
    Effect.gen(function* () {
      const { root, project, proxy, git, branch, allowlist, credentials } = yield* gitFixture;
      for (const remote of ["origin", "fork"]) {
        yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/${remote}.git`);
        yield* git(project, "remote", "add", remote, `${root}/${remote}.git`);
        yield* git(project, "push", "-q", remote, "main");
      }
      // A pull request of a fork's main, which its thread is served as main.
      yield* git(project, "config", "branch.main.t3-push-target", "fork refs/heads/main");
      yield* Ref.set(branch, "main");
      const [ours, theirs] = [
        yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "nobody fetched"),
        yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "of the fork"),
      ];
      yield* git(project, "push", "-q", `${root}/origin.git`, `${ours}:refs/heads/main`);
      yield* git(project, "push", "-q", `${root}/fork.git`, `${theirs}:refs/heads/main`);
      const repository = yield* proxy.repository(vmId);
      assert.deepEqual(yield* repository!.setup!.commits, { start: theirs, defaultBranch: ours });

      // Its image is for threads with the same network, so only if the setup kept to that.
      const setupSocket = yield* serveProxy(proxy, vmId, () => {}, true);
      const connect = guestRequest(setupSocket, "CONNECT npm.example:443 HTTP/1.1\r\n\r\n");
      const before = yield* repository!.setup!.access;
      yield* connect;
      assert.isTrue(yield* before.kept);
      yield* Ref.set(allowlist, ["pypi.example"]);
      yield* connect;
      yield* Ref.set(allowlist, []);
      assert.isFalse(yield* before.kept);
      const key = Effect.map(repository!.setup!.access, (access) => access.key);
      assert.equal(yield* key, before.key);
      const wildcard = { host: "*.example", header: { name: "x-token", value: "hunter2" } };
      const keys = [before.key];
      // A host that goes without the wildcard's credential is another access than one with it.
      for (const added of [[], [wildcard], [wildcard, { host: "pypi.example" }]]) {
        yield* Ref.set(allowlist, ["pypi.example"]);
        yield* Ref.set(credentials, added);
        keys.push(yield* key);
      }
      assert.lengthOf(new Set(keys), 4);
      yield* Ref.set(credentials, [
        wildcard,
        { host: "pypi.example" },
        { host: "npm.example", header: wildcard.header, vmOnly: true },
      ]);
      assert.equal(yield* key, keys.at(-1));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("takes the default branch from what the remote itself said, and never guesses it", () =>
    Effect.gen(function* () {
      const { root, project, proxy, git, guest, branch } = yield* gitFixture;
      const origin = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", "-b", "develop", origin);
      yield* git(project, "remote", "add", "origin", origin);
      yield* git(project, "push", "-q", "origin", "main:develop");
      const good = yield* git(project, "rev-parse", "main");
      // Anyone who can push, a guest included, can add a branch of a usual name.
      const evil = yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "evil");
      yield* git(project, "push", "-q", "origin", `${evil}:refs/heads/main`);
      yield* git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      yield* Ref.set(branch, "main");
      const commits = Effect.flatMap(proxy.repository(vmId), (found) => found!.setup!.commits);
      assert.deepEqual(yield* commits, { start: evil, defaultBranch: good });

      // Another remote under the name says nothing yet, and the first one's answer isn't its.
      const other = `${root}/other.git`;
      yield* git(project, "remote", "set-url", "origin", other);
      assert.deepEqual(yield* commits, { start: evil, defaultBranch: undefined });
      yield* git(project, "remote", "set-url", "origin", origin);
      assert.deepEqual(yield* commits, { start: evil, defaultBranch: good });

      // A HEAD without a branch fails no fetch, and what it named before is not used on.
      yield* git(origin, "symbolic-ref", "HEAD", "refs/heads/gone");
      const moved = yield* git(project, "commit-tree", "main^{tree}", "-p", "main", "-m", "moved");
      yield* git(origin, "fetch", "-q", project, `+${moved}:refs/heads/main`);
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const push = yield* guest(`${root}/guest`, "push", "-q", "origin", "HEAD:refs/heads/work");
      assert.equal(push.exitCode, 0, push.stderr);
      assert.deepEqual(yield* commits, { start: moved, defaultBranch: undefined });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("remembers which branch the remote's HEAD names where others have its commit", () =>
    Effect.gen(function* () {
      const { root, project, proxy, git, guest } = yield* gitFixture;
      const origin = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", "-b", "develop", origin);
      yield* git(project, "remote", "add", "origin", origin);
      yield* git(project, "push", "-q", "origin", "main:develop", "main:main");
      const remembered = git(project, "for-each-ref", "--format=%(symref)", "refs/t3/remote-head");
      yield* proxy.repository(vmId);
      assert.equal((yield* remembered).trim(), "refs/t3/mirror/origin/develop");
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      yield* guest(`${root}/guest`, "commit", "-q", "--allow-empty", "-m", "work");
      const push = yield* guest(`${root}/guest`, "push", "-q", "origin", "HEAD:refs/heads/develop");
      assert.equal(push.exitCode, 0, push.stderr);
      assert.equal((yield* remembered).trim(), "refs/t3/mirror/origin/develop");

      // The same commit again, so only the remote can tell.
      yield* git(origin, "update-ref", "refs/heads/main", "refs/heads/develop");
      yield* git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
      yield* proxy.refreshBranches(project);
      assert.equal((yield* remembered).trim(), "refs/t3/mirror/origin/main");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["pushurl", "pushInsteadOf", "pushDefault"] as const)(
    "goes by the repository pushes go to where that is another than the one it fetches (%s)",
    (setting) =>
      Effect.gen(function* () {
        const { root, project, git, guest, branch } = yield* gitFixture;
        const [bare, fork] = [`${root}/origin.git`, `${root}/fork.git`];
        for (const repository of [bare, fork]) {
          yield* git(root, "init", "-q", "--bare", "-b", "main", repository);
          yield* git(project, "push", "-q", repository, "main");
        }
        yield* git(project, "remote", "add", "origin", bare);
        if (setting === "pushurl") yield* git(project, "config", "remote.origin.pushurl", fork);
        if (setting === "pushInsteadOf") {
          yield* git(project, "config", "--global", `url.${fork}.pushInsteadOf`, bare);
        }
        if (setting === "pushDefault") {
          yield* git(project, "remote", "add", "fork", fork);
          yield* git(project, "config", "remote.pushDefault", "fork");
        }
        yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
        const work = `${root}/guest`;
        let version = 0;
        const push = Effect.fnUntraced(function* (branch: string) {
          yield* guest(work, "commit", "-q", "--amend", "-m", `version ${++version}`);
          const pushed = yield* guest(
            work,
            "push",
            "--force",
            "origin",
            `HEAD:refs/heads/${branch}`,
          );
          const head = (yield* guest(work, "rev-parse", "HEAD")).stdout.trim();
          const landed = (yield* git(fork, "for-each-ref", `refs/heads/${branch}`)).startsWith(
            head,
          );
          assert.equal(landed, pushed.exitCode === 0, pushed.stderr);
          return pushed;
        });
        yield* guest(work, "switch", "-q", "-c", THREAD_BRANCH);
        for (const round of ["new", "rewritten", "rewritten again"]) {
          const landed = yield* push(THREAD_BRANCH);
          assert.equal(landed.exitCode, 0, `${setting}, ${round}: ${landed.stderr}`);
          yield* guest(work, "fetch", "-q", "--prune", "origin");
        }
        assert.equal(yield* git(bare, "for-each-ref", `refs/heads/${THREAD_BRANCH}`), "");
        const start = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL, "refs/t3/start");
        assert.include(start.stdout, (yield* guest(work, "rev-parse", "HEAD")).stdout.trim());

        // A branch that is gone from there is gone for the VMs of other threads.
        yield* Ref.set(branch, "another");
        yield* git(fork, "branch", "short-lived");
        const listed = guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL).pipe(
          Effect.map(({ stdout }) => refNames(stdout)),
        );
        yield* push("made-by-push");
        assert.includeMembers(yield* listed, ["refs/heads/short-lived", "refs/heads/made-by-push"]);
        yield* git(fork, "branch", "-D", "short-lived", "made-by-push");
        yield* push("so-the-next-fetch-is-due");
        assert.notIncludeMembers(yield* listed, ["refs/heads/short-lived"]);
        assert.notInclude(yield* listed, "refs/heads/made-by-push");

        // Only the repository pushed to has someone else's commit.
        for (const branch of [THREAD_BRANCH, "stale"]) {
          const others = yield* git(fork, "commit-tree", "main^{tree}", "-m", "someone else's");
          yield* git(fork, "update-ref", `refs/heads/${branch}`, others);
          const unseen = yield* push(branch);
          assert.include(unseen.stderr, "isn't what this VM last fetched", setting);
          assert.equal(yield* git(fork, "rev-parse", `refs/heads/${branch}`), others);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("takes a remote of any name for the project's, and refuses to guess among several", () =>
    Effect.gen(function* () {
      const { root, project, git, guest } = yield* gitFixture;
      const pushed = yield* git(project, "rev-parse", "main");
      yield* git(project, "branch", "private");
      yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/up.git`);
      yield* git(project, "remote", "add", "github", `${root}/up.git`);
      yield* git(project, "push", "-q", "github", "main");
      const list = guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL);
      const served = `${pushed}\tHEAD\n${pushed}\trefs/heads/main\n`;
      assert.equal((yield* list).stdout, served);
      yield* git(project, "remote", "add", "octocat", `${root}/fork.git`);
      const refused = yield* list;
      assert.notEqual(refused.exitCode, 0);
      assert.equal(refused.stdout, "");
      assert.include(refused.stderr, "Name one of them origin");
      // As preparing a fork's pull request leaves it.
      yield* git(project, "config", "remote.octocat.t3-added", "true");
      assert.equal((yield* list).stdout, served);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("starts no maintenance on a push, which would drop the user's own objects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, git, guest } = yield* gitFixture;
      yield* git(project, "commit", "-q", "--allow-empty", "-m", "dropped, but in the reflog");
      const dropped = yield* git(project, "rev-parse", "HEAD");
      yield* git(project, "reset", "-q", "--hard", "HEAD~");
      yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/origin.git`);
      yield* git(project, "remote", "add", "origin", `${root}/origin.git`);
      yield* git(project, "push", "-q", "origin", "main");
      // It starts its own, safely: it has all the refs of its objects.
      yield* git(`${root}/origin.git`, "config", "receive.autogc", "false");
      // So does the project's repository after a fetch, unless the user turned that off.
      yield* git(project, "config", "maintenance.auto", "false");
      const trace = `${root}/trace`;
      yield* fs.writeFileString(
        `${root}/route-bin/trace-git`,
        (yield* fs.readFileString(`${root}/route-bin/git`)).replace(
          "#!/bin/sh\n",
          `#!/bin/sh\nexport GIT_TRACE2_EVENT='${trace}'\n`,
        ),
      );
      yield* fs.chmod(`${root}/route-bin/trace-git`, 0o755);
      yield* fs.rename(`${root}/route-bin/trace-git`, `${root}/route-bin/git`);
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* guest(work, "commit", "-q", "--allow-empty", "-m", "guest change");
      const push = yield* guest(work, "push", "origin", `HEAD:refs/heads/${THREAD_BRANCH}`);
      assert.equal(push.exitCode, 0, push.stderr);
      const started = yield* fs.readFileString(trace);
      assert.include(started, '"receive-pack"');
      assert.deepEqual(
        started.split("\n").filter((line) => /"(?:gc|maintenance|repack|prune)"/u.test(line)),
        [],
      );
      assert.isFalse(yield* fs.exists(`${project}/.git/objects/maintenance.lock`));
      yield* git(project, "cat-file", "-e", dropped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("tidies the project's objects after a fetch, without the guest waiting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, git, guest } = yield* gitFixture;
      yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/origin.git`);
      yield* git(project, "remote", "add", "origin", `${root}/origin.git`);
      yield* git(project, "push", "-q", "origin", "main");
      yield* git(project, "config", "maintenance.auto", "false");
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      for (const name of ["a", "b", "c", "d"]) {
        yield* guest(work, "commit", "-q", "--allow-empty", "-m", name);
        const push = yield* guest(work, "push", "origin", `HEAD:refs/heads/${name}`);
        assert.equal(push.exitCode, 0, push.stderr);
      }
      const packs = fs
        .readDirectory(`${project}/.git/objects/pack`)
        .pipe(Effect.map((names) => names.filter((name) => name.endsWith(".pack")).length));
      assert.equal(yield* packs, 4);
      // As old as what Git would delete.
      const dropped = yield* git(project, "commit-tree", "main^{tree}", "-m", "dropped");
      yield* fs.utimes(`${project}/.git/objects/${dropped.slice(0, 2)}/${dropped.slice(2)}`, 0, 0);

      const [gate, done] = [`${root}/gate`, `${root}/done`];
      yield* Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [gate, done]));
      const shim = `${root}/route-bin/git`;
      yield* fs.writeFileString(
        `${shim}-new`,
        (yield* fs.readFileString(shim)).replace(
          /\nexec ('.*') "\$@"\n$/u,
          `\ncase " $* " in " maintenance run "*) cat '${gate}' > /dev/null; $1 "$@"; echo done > '${done}'; exit ;; esac\nexec $1 "$@"\n`,
        ),
      );
      yield* fs.chmod(`${shim}-new`, 0o755);
      yield* fs.rename(`${shim}-new`, shim);
      yield* git(project, "config", "--unset", "maintenance.auto");
      yield* git(project, "config", "gc.autoPackLimit", "2");
      yield* git(project, "config", "maintenance.strategy", "gc");
      const listed = yield* guest(root, "ls-remote", VmProxy.VM_GIT_REMOTE_URL);
      assert.equal(listed.exitCode, 0, listed.stderr);
      assert.equal(yield* packs, 4);
      yield* fs.writeFileString(gate, "");
      assert.equal(yield* fs.readFileString(done), "done\n");
      assert.isBelow(yield* packs, 4);
      yield* git(project, "cat-file", "-e", dropped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("publishes and names no commit a guest wasn't served, even one it knows by id", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, socketPath, git, guest } = yield* gitFixture;
      yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/origin.git`);
      yield* git(project, "remote", "add", "origin", `${root}/origin.git`);
      yield* git(project, "push", "-q", "origin", "main");
      // The project borrows objects, as `git clone --reference` makes it.
      const lender = `${root}/lender`;
      yield* git(root, "init", "-q", "-b", "elsewhere", lender);
      yield* git(lender, "commit", "-q", "--allow-empty", "-m", "of another repository");
      const elsewhere = yield* git(lender, "rev-parse", "HEAD");
      yield* fs.writeFileString(
        `${project}/.git/objects/info/alternates`,
        `${lender}/.git/objects\n`,
      );
      const advertised = yield* guestRequest(
        socketPath,
        "GET /project.git/info/refs?service=git-receive-pack HTTP/1.1\r\nHost: git.t3.internal\r\nConnection: close\r\n\r\n",
      );
      assert.include(advertised, "refs/heads/main");
      assert.notInclude(advertised, elsewhere);

      yield* git(project, "switch", "-q", "-c", "private");
      yield* fs.writeFileString(`${project}/README.md`, "secret\n");
      yield* git(project, "commit", "-q", "-am", "private");
      const hidden = yield* git(project, "rev-parse", "HEAD");
      const tree = yield* git(project, "rev-parse", "main^{tree}");
      const person = "A <a@b> 1 +0000";
      const quoting = `tree ${tree}\nauthor ${person}\ncommitter ${person}\n\n`;
      const content = yield* git(project, "cat-file", "commit", hidden).pipe(
        Effect.map((text) => `${text}\n`),
      );
      const copied = NodeCrypto.createHash("sha1")
        .update(`commit ${quoting.length + content.length}\0${quoting}${content}`)
        .digest("hex");
      for (const [commit, entries] of [
        [hidden, []],
        // A commit of the guest's that quotes the hidden one, which the host would fill in.
        [copied, [packDelta({ id: hidden, size: content.length }, quoting)]],
      ] as const) {
        const answer = yield* guestRequest(socketPath, forgedPush("stolen", commit, entries));
        assert.include(answer, "unpack ok");
        assert.include(answer, "ng refs/heads/stolen pre-receive hook declined");
      }
      assert.notInclude(yield* git(`${root}/origin.git`, "for-each-ref"), "stolen");

      // The host having a commit is no reason to refuse it from a guest that has it too.
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* git(work, "fetch", "-q", project, "private");
      const owned = yield* guest(work, "push", "origin", "FETCH_HEAD:refs/heads/owned");
      assert.equal(owned.exitCode, 0, owned.stderr);
      // Nor is a push without new objects, or one that brings an old file back.
      const again = yield* guest(work, "push", "origin", "FETCH_HEAD:refs/heads/again");
      assert.equal(again.exitCode, 0, again.stderr);
      yield* git(work, "merge", "-q", "--ff-only", "FETCH_HEAD");
      yield* git(work, "commit", "-q", "--allow-empty", "-m", "between");
      yield* git(work, "checkout", "-q", "HEAD~2", "--", "README.md");
      yield* git(work, "commit", "-q", "-m", "restored");
      const restored = yield* guest(work, "push", "origin", "HEAD:refs/heads/owned");
      assert.equal(restored.exitCode, 0, restored.stderr);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs no file of the project, and serves nothing where its Git config needs one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, project, routeGitLog, git, guest } = yield* gitFixture;
      yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "guest");
      const work = `${root}/guest`;
      yield* git(project, "config", "include.path", "../team.gitconfig");
      const ran = `${root}/ran`;
      yield* fs.writeFileString(
        `${project}/team.gitconfig`,
        `[core]\nsshCommand = "touch ${ran}; false"\nfsmonitor = "touch ${ran}; false"\n`,
      );
      const push = ["push", "origin", `HEAD:refs/heads/${THREAD_BRANCH}`];
      for (const args of [["fetch"], push]) {
        const result = yield* guest(work, ...args);
        assert.notEqual(result.exitCode, 0);
        assert.include(result.stderr, "a file in the project folder");
      }
      yield* git(project, "config", "--unset", "include.path");

      // A push looks at the files of the checked-out branch, which a `clean` filter reads.
      yield* git(project, "config", "filter.own.clean", `touch ${ran}; cat`);
      const refused = yield* guest(work, ...push);
      assert.include(refused.stderr, "sets filter.own.clean to a program");
      yield* git(project, "config", "--unset", "filter.own.clean");

      // No code of a project is needed to serve it, so a merge driver or its `bin` don't matter.
      yield* git(project, "config", "merge.own.driver", `touch ${ran}; ./driver %A`);
      yield* git(project, "switch", "-q", THREAD_BRANCH);
      yield* git(root, "init", "-q", "--bare", "-b", "main", `${root}/up.git`);
      yield* git(project, "remote", "add", "origin", `${root}/up.git`);
      yield* git(project, "push", "-q", "origin", "main");
      yield* fs.makeDirectory(`${project}/bin`);
      for (const name of ["git", "timeout", "env", "grep", "sed"]) {
        yield* fs.writeFileString(`${project}/bin/${name}`, `#!/bin/sh\n/bin/touch ${ran}\n`);
        yield* fs.chmod(`${project}/bin/${name}`, 0o755);
      }
      yield* fs.writeFileString(`${project}/.git/info/exclude`, "bin\nteam.gitconfig\n");
      yield* guest(work, "commit", "-q", "--allow-empty", "-m", "from the guest");
      const landed = yield* guest(work, ...push);
      assert.equal(landed.exitCode, 0, landed.stderr);
      assert.include(landed.stderr, `T3 Code pushed ${THREAD_BRANCH} to origin.`);
      const cloned = yield* guest(root, "clone", "-q", VmProxy.VM_GIT_REMOTE_URL, "second");
      assert.equal(cloned.exitCode, 0, cloned.stderr);
      assert.isFalse(yield* fs.exists(ran));
      assert.include(yield* fs.readFileString(routeGitLog), "=merge.own.driver\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
