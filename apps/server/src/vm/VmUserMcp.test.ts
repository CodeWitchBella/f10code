// oxlint-disable effecttsgo/node-builtin-import -- the bridge answers Node requests, as the guest proxy hands them.
// oxlint-disable effecttsgo/global-fetch-in-effect -- the test speaks raw MCP over HTTP, as the guest does.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpStdioTransport } from "@t3tools/contracts/agentTools";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as VmUserMcp from "./VmUserMcp.ts";

// A stdio MCP server: `whoami` reports what the host process got; `hang` never answers. It holds
// a connection to the test while it lives, so the test sees it die.
const FIXTURE = `
import * as net from "node:net";
import * as readline from "node:readline";
net.connect(Number(process.env.FIXTURE_PORT)).write(process.pid + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") {
    return reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1.0.0" },
    });
  }
  if (message.method === "tools/list") {
    const schema = { type: "object", properties: {} };
    return reply({ tools: [{ name: "whoami", inputSchema: schema }, { name: "hang", inputSchema: schema }] });
  }
  if (message.method === "tools/call" && message.params.name === "whoami") {
    const text = JSON.stringify({ secret: process.env.FIXTURE_SECRET, pid: process.pid, cwd: process.cwd() });
    return reply({ content: [{ type: "text", text }] });
  }
  if (message.method === "tools/call") return;
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
});
`;

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const whoami = (client: Client) =>
  Effect.promise(() => client.callTool({ name: "whoami", arguments: {} })).pipe(
    Effect.map((result) => {
      const [first] = result.content as ReadonlyArray<{ readonly text: string }>;
      return JSON.parse(first!.text) as {
        readonly secret: string;
        readonly pid: number;
        readonly cwd: string;
      };
    }),
  );

describe("VmUserMcp", () => {
  it.live(
    "bridges a guest's MCP session to its own host process per thread, until the VM stops or the opt-in goes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-mcp-test-" });
        const fixture = path.join(directory, "server.mjs");
        yield* fs.writeFileString(fixture, FIXTURE);
        // Each fixture process's connection, by pid; it closes when the process dies.
        const lives = new Map<number, Deferred.Deferred<void>>();
        const alive = NodeNet.createServer((socket) => {
          const died = Deferred.makeUnsafe<void>();
          socket.once("data", (chunk) => lives.set(Number(String(chunk).trim()), died));
          socket.on("close", () => Deferred.doneUnsafe(died, Effect.void));
          socket.on("error", () => {});
        });
        yield* Effect.acquireRelease(
          Effect.callback<void>((resume) => {
            alive.listen(0, "127.0.0.1", () => resume(Effect.void));
          }),
          () => Effect.sync(() => alive.close()),
        );
        const alivePort = (alive.address() as NodeNet.AddressInfo).port;
        // Behind a shell that stays, as `npx` or `uvx` do: the server is the shell's child.
        const transport: McpStdioTransport = {
          type: "stdio",
          command: "/bin/sh",
          args: ["-c", '"$0" "$1"; exit', process.execPath, fixture],
          env: [
            { name: "FIXTURE_SECRET", value: "host-secret", sensitive: true },
            { name: "FIXTURE_PORT", value: String(alivePort), sensitive: false },
          ],
        };
        const optedIn = new Set([`${threadA}/fixture`, `${threadB}/fixture`]);
        const stopped = new Map([
          [threadA, yield* Deferred.make<void>()],
          [threadB, yield* Deferred.make<void>()],
        ]);
        const changes = yield* PubSub.unbounded<void>();
        const bridges = yield* VmUserMcp.make({
          allowed: (threadId, name) =>
            Effect.succeed(optedIn.has(`${threadId}/${name}`) ? transport : undefined),
          vmStopped: (threadId) => Deferred.await(stopped.get(threadId)!),
          policyChanges: Stream.fromPubSub(changes),
        });

        // Stands in for the proxy's route: the thread from the path, as the proxy takes it from the VM.
        const run = yield* FiberSet.makeRuntimePromise<never>();
        const server = NodeHttp.createServer((request, response) => {
          const [, threadId, name] = (request.url ?? "").split("/");
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            void run(
              Effect.gen(function* () {
                const handler = yield* bridges.handler(ThreadId.make(threadId!), name!);
                if (handler === undefined) {
                  response.writeHead(403);
                  return void response.end();
                }
                yield* handler({
                  request,
                  response,
                  body: request.method === "POST" ? JSON.parse(text) : undefined,
                });
              }),
              // Requests still open when the test's scope closes are interrupted with it.
            ).catch(() => {});
          });
        });
        yield* Effect.acquireRelease(
          Effect.callback<void>((resume) => {
            server.listen(0, "127.0.0.1", () => resume(Effect.void));
          }),
          () => Effect.sync(() => server.close()),
        );
        const address = server.address();
        const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
        const connect = (threadId: ThreadId) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              const client = new Client({ name: "guest", version: "1.0.0" });
              await client.connect(
                new StreamableHTTPClientTransport(new URL(`${origin}/${threadId}/fixture`)),
              );
              return client;
            }),
            (client) => Effect.promise(() => client.close()),
          );

        const guestA = yield* connect(threadA);
        const tools = yield* Effect.promise(() => guestA.listTools());
        assert.deepEqual(
          tools.tools.map((tool) => tool.name),
          ["whoami", "hang"],
        );
        const a = yield* whoami(guestA);
        // The configured secret reaches the host process; the guest only sees what a tool returns.
        assert.equal(a.secret, "host-secret");
        assert.notEqual(a.cwd, process.cwd());
        assert.deepEqual(yield* fs.readDirectory(a.cwd), []);

        const guestB = yield* connect(threadB);
        const b = yield* whoami(guestB);
        assert.notEqual(b.pid, a.pid);

        // Codex opens another session beside a thread's own, which goes on.
        const besideA = yield* connect(threadA);
        const beside = yield* whoami(besideA);
        assert.notEqual(beside.pid, a.pid);
        assert.equal((yield* whoami(guestA)).pid, a.pid);

        // A's VM stops: its session ends with its process, and a request in flight with it.
        const sessionId = (guestA.transport as StreamableHTTPClientTransport).sessionId!;
        const pending = yield* Effect.promise(() =>
          fetch(`${origin}/${threadA}/fixture`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-session-id": sessionId,
              "mcp-protocol-version": "2025-06-18",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 99,
              method: "tools/call",
              params: { name: "hang", arguments: {} },
            }),
          }),
        );
        assert.equal(pending.status, 200);
        yield* Deferred.succeed(stopped.get(threadA)!, undefined);
        assert.notInclude(yield* Effect.promise(() => pending.text()), '"id":99');
        yield* Deferred.await(lives.get(a.pid)!);
        yield* Deferred.await(lives.get(beside.pid)!);
        const gone = yield* Effect.promise(() =>
          fetch(`${origin}/${threadA}/fixture`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-session-id": sessionId,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list" }),
          }),
        );
        assert.equal(gone.status, 404);
        assert.equal((yield* whoami(guestB)).pid, b.pid);

        // B's opt-in goes: its process ends with the next settings change.
        optedIn.delete(`${threadB}/fixture`);
        yield* PubSub.publish(changes, undefined);
        const refused = yield* Effect.promise(() =>
          guestB.callTool({ name: "whoami", arguments: {} }).then(
            () => "answered",
            () => "refused",
          ),
        );
        assert.equal(refused, "refused");
        optedIn.add(`${threadB}/fixture`);
        const reconnected = yield* connect(threadB);
        const reconnectedPid = (yield* whoami(reconnected)).pid;
        assert.notEqual(reconnectedPid, b.pid);

        // Nothing starts for a start the SDK would refuse, and a guest can't start it in a loop.
        const kept: Array<string> = [];
        const end = (session: string) =>
          Effect.promise(() =>
            fetch(`${origin}/${threadB}/fixture`, {
              method: "DELETE",
              headers: { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" },
            }).then((response) => response.body?.cancel()),
          );
        const initialize = (accept: string) =>
          Effect.promise(() =>
            fetch(`${origin}/${threadB}/fixture`, {
              method: "POST",
              headers: { "content-type": "application/json", accept },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  clientInfo: { name: "guest", version: "1.0.0" },
                },
              }),
            }).then(async (response) => {
              await response.body?.cancel();
              const session = response.headers.get("mcp-session-id");
              if (session !== null) kept.push(session);
              return response.status;
            }),
          );
        assert.equal(yield* initialize("application/json"), 400);
        const start = initialize("application/json, text/event-stream");
        // The 17th session is refused, rather than given the place of one that is in use.
        const beside16 = yield* Effect.replicateEffect(start, 16);
        assert.deepEqual(beside16, [...Array.from({ length: 15 }, () => 200), 429]);
        assert.equal((yield* whoami(reconnected)).pid, reconnectedPid);
        yield* Effect.forEach(kept.splice(0), end);
        // 17 starts so far, with the first connection and the reconnection.
        const statuses = yield* Effect.replicateEffect(
          Effect.tap(start, () => Effect.forEach(kept.splice(0), end)),
          14,
        );
        assert.deepEqual(statuses, [...Array.from({ length: 13 }, () => 200), 429]);
        assert.equal((yield* whoami(reconnected)).pid, reconnectedPid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
