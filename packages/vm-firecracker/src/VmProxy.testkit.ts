// oxlint-disable effecttsgo/node-builtin-import -- the fixtures speak raw HTTP and TLS as a guest and an upstream would, and run real git.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as NodeZlib from "node:zlib";

import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import type { VmMcpServe, VmProxy } from "./VmProxy.ts";

// Non-secret, self-signed certificate for 127.0.0.1 and allowed.example, valid until 2126.
export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgr7mdrbphJ+DhhO0w
/TyRC+tCzF+fhMvfX2xKras7EnChRANCAARRZfvUxS6Yb2v/4y3w9ZOhro1mzLRS
9opd7IBCDglRZiZKTDijY9APlRu5kcI8aruRUlvrDxSjr/uM4Lgw3ySa
-----END PRIVATE KEY-----
`;
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBlzCCATygAwIBAgIUaslJEYLwU6ozT7/exQT+bBaIeSgwCgYIKoZIzj0EAwIw
HzEdMBsGA1UEAwwUdDNjb2RlIHZtIHByb3h5IHRlc3QwIBcNMjYxMjA0MDExMDU3
WhgPMjEyNjExMTAwMTEwNTdaMB8xHTAbBgNVBAMMFHQzY29kZSB2bSBwcm94eSB0
ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUWX71MUumG9r/+Mt8PWToa6N
Zsy0UvaKXeyAQg4JUWYmSkw4o2PQD5UbuZHCPGq7kVJb6w8Uo6/7jOC4MN8kmqNU
MFIwHQYDVR0OBBYEFC+Ygv29I/l1Le6EPjMQbAAiyn4pMA8GA1UdEwEB/wQFMAMB
Af8wIAYDVR0RBBkwF4cEfwAAAYIPYWxsb3dlZC5leGFtcGxlMAoGCCqGSM49BAMC
A0kAMEYCIQCf+BxeyfaihvQ+oLmnZMWI9eOK+ki6bT57Yx5qXPh5ZwIhAI0LzmnW
GV2/hXyUbCAtaOZh6K1rj9vJAoicbibDhti0
-----END CERTIFICATE-----
`;

export interface UpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  readonly body: string;
}

export interface UpstreamReply {
  readonly status: number;
  readonly statusMessage?: string;
  readonly headers?: Readonly<Record<string, string | Array<string>>>;
  /** Written in order; a Deferred holds the rest of the body until it completes. */
  readonly chunks: ReadonlyArray<string | Deferred.Deferred<void>>;
}

const sendReply = (
  response: NodeHttp.ServerResponse,
  reply: UpstreamReply,
  runPromise: (effect: Effect.Effect<void>) => Promise<void>,
) => {
  response.writeHead(reply.status, reply.statusMessage, reply.headers);
  void (async () => {
    for (const chunk of reply.chunks) {
      if (typeof chunk === "string") response.write(chunk);
      else await runPromise(Deferred.await(chunk));
    }
    response.end();
  })();
};

/** Stands in for the server's T3 MCP route. */
export const fakeMcp = (reply: () => UpstreamReply) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<UpstreamRequest>();
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const serveMcp: VmMcpServe = ({ request, response, headers, body }) =>
      Effect.sync(() => {
        Queue.offerUnsafe(requests, {
          method: request.method ?? "",
          url: request.url ?? "",
          headers: headers as UpstreamRequest["headers"],
          body: body.toString("utf8"),
        });
        sendReply(response, reply(), runPromise);
      });
    return { serveMcp, requests };
  });

/** A TLS server on 127.0.0.1 standing in for the provider API or an allowlisted host. */
export const fakeUpstream = (reply: (request: UpstreamRequest) => UpstreamReply) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<UpstreamRequest>();
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttps.Server>((resume) => {
        const handler: NodeHttp.RequestListener = (req, res) => {
          const chunks: Array<Buffer> = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const request = {
              method: req.method ?? "",
              url: req.url ?? "",
              headers: req.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            };
            Queue.offerUnsafe(requests, request);
            sendReply(res, reply(request), runPromise);
          });
        };
        const server = NodeHttps.createServer({ key: TEST_KEY, cert: TEST_CERT }, handler);
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          server.closeAllConnections();
          server.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { port, requests };
  });

/** For `VmProxyOptions.thread`: every VM has only its own thread. */
export const ownThread = (vmId: VmId, claim: string | undefined) =>
  Effect.succeed(claim === undefined || claim === vmId ? ThreadId.make(vmId) : undefined);

/** Serves the proxy on a unix socket, as the VM runtime does on the guest's vsock port. */
export const serveProxy = (
  proxy: VmProxy,
  vmId: VmId,
  holdsVm: (holds: boolean) => void = () => {},
  setup?: true,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-proxy-" });
    const socketPath = path.join(directory, "v.sock_3128");
    const server = yield* NodeSocketServer.make({ path: socketPath });
    yield* server
      .run((socket) => proxy.handle({ vmId, socket, holdsVm, ...(setup ? { setup } : {}) }))
      .pipe(Effect.ignore, Effect.forkScoped);
    return socketPath;
  });

/** Serves the proxy on 127.0.0.1, as the guest's forwarder does for clients that read `HTTP_PROXY`. */
export const serveProxyTcp = (proxy: VmProxy, vmId: VmId) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
    yield* server
      .run((socket) => proxy.handle({ vmId, socket, holdsVm: () => {} }))
      .pipe(Effect.ignore, Effect.forkScoped);
    return "port" in server.address ? server.address.port : 0;
  });

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs git with exactly `env`; a failing command is a result, not an error. */
export const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) =>
  Effect.callback<GitResult>((resume) => {
    const child = NodeChildProcess.execFile(
      "git",
      args,
      { cwd, env, encoding: "utf8" },
      (error, stdout, stderr) =>
        resume(
          Effect.succeed({
            exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : -1,
            stdout,
            stderr,
          }),
        ),
    );
    return Effect.sync(() => void child.kill());
  });

/** Sends raw bytes as the guest would and reads until the proxy closes the connection. */
export const guestRequest = (socketPath: string, request: string | Buffer) =>
  Effect.callback<string, Error>((resume) => {
    const socket = NodeNet.createConnection(socketPath, () => socket.write(request));
    const chunks: Array<Buffer> = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", (error) => resume(Effect.fail(error)));
    socket.on("close", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
    return Effect.sync(() => socket.destroy());
  });

const packSize = (size: number, first: number, bits: number) => {
  const bytes = [first | (size & (2 ** bits - 1))];
  for (let rest = size >>> bits; rest > 0; rest >>>= 7) {
    bytes[bytes.length - 1]! |= 0x80;
    bytes.push(rest & 0x7f);
  }
  return Buffer.from(bytes);
};

/** A pack entry for `text` followed by all of an object that only the receiver has. */
export const packDelta = (base: { readonly id: string; readonly size: number }, text: string) => {
  const inserts = Array.from({ length: Math.ceil(text.length / 127) }, (_, index) => {
    const part = Buffer.from(text.slice(index * 127, (index + 1) * 127));
    return Buffer.concat([Buffer.from([part.length]), part]);
  });
  const delta = Buffer.concat([
    packSize(base.size, 0, 7),
    packSize(text.length + base.size, 0, 7),
    ...inserts,
    Buffer.from([0x80 | 0x10 | 0x20, base.size & 0xff, base.size >>> 8]),
  ]);
  // 7: a delta against the object named by its id.
  return Buffer.concat([
    packSize(delta.length, 7 << 4, 4),
    Buffer.from(base.id, "hex"),
    NodeZlib.deflateSync(delta),
  ]);
};

/** A push as no git would send it: a new branch at any commit, with any pack. */
export const forgedPush = (branch: string, commit: string, entries: ReadonlyArray<Buffer>) => {
  const command = `${"0".repeat(40)} ${commit} refs/heads/${branch}\0 report-status`;
  const pack = Buffer.concat([
    Buffer.from("PACK\0\0\0\x02"),
    Buffer.from([0, 0, 0, entries.length]),
    ...entries,
  ]);
  const body = Buffer.concat([
    Buffer.from(`${(command.length + 4).toString(16).padStart(4, "0")}${command}0000`),
    pack,
    NodeCrypto.createHash("sha1").update(pack).digest(),
  ]);
  return Buffer.concat([
    Buffer.from(
      `POST /project.git/git-receive-pack HTTP/1.1\r\nHost: git.t3.internal\r\nContent-Type: application/x-git-receive-pack-request\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
    ),
    body,
  ]);
};

/** Like `guestRequest`, but hands over the response as it arrives; the queue ends when the proxy closes. */
export const guestStream = (socketPath: string, request: string) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = NodeNet.createConnection(socketPath, () => socket.write(request));
        socket.on("data", (chunk: Buffer) => Queue.offerUnsafe(received, chunk.toString("utf8")));
        socket.on("close", () => Queue.endUnsafe(received));
        return socket;
      }),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    return received;
  });

/**
 * Opens a CONNECT tunnel and, when the proxy answers 200, speaks TLS through it to `servername`
 * (trusting `ca`, by default the test certificate) and sends `request`, by default one GET.
 * Returns the proxy's answer to CONNECT and what came back over TLS.
 */
export const guestTunnel = (
  socketPath: string,
  authority: string,
  servername: string,
  options: {
    readonly ca?: string;
    readonly request?: string;
    /** Gets a way to send more in the tunnel, once the first request is out. */
    readonly onSent?: (send: (data: string) => void) => void;
  } = {},
) =>
  Effect.callback<{ readonly connect: string; readonly tunneled: string | undefined }, Error>(
    (resume) => {
      const socket = NodeNet.createConnection(socketPath, () =>
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
      );
      let head = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        const connect = head.subarray(0, end + 4).toString("utf8");
        if (!connect.startsWith("HTTP/1.1 200")) {
          const rest: Array<Buffer> = [head.subarray(end + 4)];
          socket.on("data", (more: Buffer) => rest.push(more));
          socket.on("close", () =>
            resume(
              Effect.succeed({
                connect: connect + Buffer.concat(rest).toString("utf8"),
                tunneled: undefined,
              }),
            ),
          );
          return;
        }
        const tls = NodeTls.connect({ socket, servername, ca: options.ca ?? TEST_CERT }, () => {
          tls.write(
            options.request ??
              `GET /through HTTP/1.1\r\nHost: ${servername}\r\nConnection: close\r\n\r\n`,
          );
          options.onSent?.((data) => void tls.write(data));
        });
        const tunneled: Array<Buffer> = [];
        tls.on("data", (chunk: Buffer) => tunneled.push(chunk));
        tls.on("error", (error: Error) => resume(Effect.fail(error)));
        tls.on("close", () =>
          resume(Effect.succeed({ connect, tunneled: Buffer.concat(tunneled).toString("utf8") })),
        );
      };
      socket.on("data", onData);
      socket.on("error", (error) => resume(Effect.fail(error)));
      return Effect.sync(() => socket.destroy());
    },
  );
