// oxlint-disable effecttsgo/node-builtin-import -- the MCP SDK's transports take Node requests.
// oxlint-disable effecttsgo/global-timers -- the kill escalation outlives any Effect; its timer is unref'd.
/**
 * The user's stdio MCP servers opted into VM threads, run on the host for each thread's guest
 * (`mcp.t3.internal/servers/<name>`): one process group per MCP session, which the guest's
 * `initialize` starts and its session, the opt-in or the VM's running ends.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";

import { mcpServerVariableRecord, type McpStdioTransport } from "@t3tools/contracts/agentTools";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmState } from "@t3tools/contracts/vm";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { VmUserMcpHandler } from "@t3tools/vm-firecracker/proxy";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as VmAccess from "./VmAccess.ts";
import { VmLoginProcesses } from "./VmLoginAgents.ts";
import { vmIdOf } from "./VmMembers.ts";

export class VmUserMcp extends Context.Service<
  VmUserMcp,
  {
    /** What answers the thread's guest for `name`; undefined when the thread may not use it now. */
    readonly handler: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<VmUserMcpHandler | undefined>;
  }
>()("t3/vm/VmUserMcp") {}

interface Bridge {
  readonly sessionId: string;
  /** The server's config it runs; another config is another process. */
  readonly key: string;
  readonly serve: (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: unknown,
  ) => Promise<void>;
  /** Whether its client is gone: it has no request open, and hasn't had one for a while. */
  readonly isOver: (now: number) => boolean;
  /** Ends the session and signals the process group; it doesn't wait for them to exit. */
  readonly close: () => void;
  /** Kills what is left of the process group at once. */
  readonly kill: () => void;
  /** Settles once the process has exited. */
  readonly exited: Promise<void>;
}

interface Ended {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stderr: string;
}

const isInitialize = (body: unknown) =>
  (Array.isArray(body) ? body : [body]).some(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      (message as { readonly method?: unknown }).method === "initialize",
  );

const transportKey = (transport: McpStdioTransport) => JSON.stringify(transport);

const jsonRpcError = (code: number, message: string) =>
  JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null });

// What the spec has a server answer for a session it doesn't know; the client starts a new one.
const SESSION_NOT_FOUND = jsonRpcError(-32001, "Session not found");
const INVALID_INITIALIZE = jsonRpcError(-32600, "Invalid initialize request");
const TOO_MANY_SESSIONS = jsonRpcError(-32000, "Too many sessions of this MCP server are in use");
const TOO_MANY_STARTS = jsonRpcError(-32000, "This MCP server was started too often; try later");

/** How many times a guest may start one server within `START_WINDOW_MS`. */
const STARTS_PER_WINDOW = 30;
/** Codex has a session for each of its subagents, and short ones of its own beside a turn. */
const MAX_SESSIONS = 16;
/** A session without a request for this long is over: its agent ended, and couldn't say so. */
const UNUSED_AFTER_MS = 10_000;
/** One whose client listened is over sooner; the MCP SDK opens a lost stream again within seconds. */
const UNHEARD_AFTER_MS = 5_000;
const START_WINDOW_MS = 60_000;
const KILL_AFTER_MS = 2_000;
const STDERR_TAIL = 4_096;

const loadSdk = () =>
  Promise.all([
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/shared/stdio.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);

/** What the SDK's HTTP transport would accept as a session's start, checked before anything runs. */
const validInitialize = async (request: NodeHttp.IncomingMessage, body: unknown) => {
  const [, , , { isInitializeRequest }] = await loadSdk();
  const accept = request.headers.accept ?? "";
  return (
    request.method === "POST" &&
    !Array.isArray(body) &&
    isInitializeRequest(body) &&
    accept.includes("application/json") &&
    accept.includes("text/event-stream") &&
    (request.headers["content-type"] ?? "").includes("application/json")
  );
};

/**
 * Runs the server in a process group of its own, so wrappers (`npx`, `uvx`, `sh -c`) go with it,
 * and relays messages between its stdio and the SDK's HTTP transport facing the guest.
 */
const openBridge = async (input: {
  readonly key: string;
  readonly transport: McpStdioTransport;
  readonly cwd: string;
  readonly now: () => number;
  readonly onClosed: () => void;
  readonly onEnded: (ended: Ended) => void;
}): Promise<Bridge> => {
  const [
    { getDefaultEnvironment },
    { StreamableHTTPServerTransport },
    { ReadBuffer, serializeMessage },
  ] = await loadSdk();
  const child = NodeChildProcess.spawn(input.transport.command, [...input.transport.args], {
    // Only HOME, LOGNAME, PATH, SHELL, TERM and USER come from the host's own environment.
    env: { ...getDefaultEnvironment(), ...mcpServerVariableRecord(input.transport.env) },
    cwd: input.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // The group is already gone.
    }
  };
  child.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });

  const sessionId = NodeCrypto.randomUUID();
  const http = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
  let requests = 0;
  let listened = false;
  let usedAt = input.now();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    input.onClosed();
    void http.close().catch(() => {});
    child.stdin.destroy();
    signalGroup("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS).unref();
  };
  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      if (!closed) input.onEnded({ code, signal, stderr });
      close();
      resolve();
    });
  });

  const buffer = new ReadBuffer();
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      buffer.append(chunk);
      for (let message = buffer.readMessage(); message !== null; message = buffer.readMessage()) {
        void http.send(message).catch(() => {});
      }
    } catch {
      close();
    }
  });
  child.stdin.on("error", close);
  http.onmessage = (message) => void child.stdin.write(serializeMessage(message));
  http.onclose = close;
  await http.start();
  return {
    sessionId,
    key: input.key,
    serve: (request, response, body) => {
      requests += 1;
      listened ||= request.method === "GET";
      response.once("close", () => {
        requests -= 1;
        usedAt = input.now();
      });
      return http.handleRequest(request, response, body);
    },
    isOver: (now) =>
      requests === 0 && now - usedAt > (listened ? UNHEARD_AFTER_MS : UNUSED_AFTER_MS),
    close,
    kill: () => signalGroup("SIGKILL"),
    exited,
  };
};

export class VmUserMcpStartError extends Schema.TaggedError<VmUserMcpStartError>()(
  "VmUserMcpStartError",
  { server: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The MCP server ${this.server} could not start.`;
  }
}

const answerJson = (response: NodeHttp.ServerResponse, status: number, text: string) =>
  Effect.sync(() => {
    if (response.headersSent) return void response.destroy();
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    response.end(text);
  });

/**
 * The bridges, given what decides them: `allowed` is the server's config while the thread may
 * use it, read for every request, after every start and on every `policyChanges`; `vmStopped`
 * completes once the thread's VM is not running (at once if it already isn't).
 */
export const make = Effect.fn("VmUserMcp.make")(function* (options: {
  readonly allowed: (
    threadId: ThreadId,
    name: string,
  ) => Effect.Effect<McpStdioTransport | undefined>;
  readonly vmStopped: (threadId: ThreadId) => Effect.Effect<void>;
  readonly policyChanges: Stream.Stream<unknown>;
}): Effect.fn.Return<VmUserMcp["Service"], never, Scope.Scope | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const run = yield* FiberSet.makeRuntime<never>();
  const clock = yield* Clock.Clock;
  const bridges = new Map<string, Set<Bridge>>();
  // Per thread and server: starts run one at a time, and how many there were lately.
  const slots = new Map<string, { readonly lock: Semaphore.Semaphore; starts: Array<number> }>();
  const idOf = (threadId: ThreadId, name: string) => `${threadId}\u0000${name}`;
  const slot = (threadId: ThreadId, name: string) => {
    const id = idOf(threadId, name);
    const existing = slots.get(id);
    if (existing !== undefined) return existing;
    const created = { lock: Semaphore.makeUnsafe(1), starts: [] as Array<number> };
    slots.set(id, created);
    return created;
  };

  const sessionsOf = (threadId: ThreadId, name: string) => [
    ...(bridges.get(idOf(threadId, name)) ?? []),
  ];
  const forget = (threadId: ThreadId, name: string, bridge: Bridge) => {
    const id = idOf(threadId, name);
    const sessions = bridges.get(id);
    sessions?.delete(bridge);
    if (sessions?.size === 0) bridges.delete(id);
  };
  /** Ends the sessions that are over; whether there is room for another beside those in use. */
  const makeRoom = (threadId: ThreadId, name: string, now: number) => {
    for (const bridge of sessionsOf(threadId, name)) if (bridge.isOver(now)) bridge.close();
    return sessionsOf(threadId, name).length < MAX_SESSIONS;
  };
  // Every process not yet exited, closed ones included: shutdown must not leave them behind.
  const running = new Set<Bridge>();

  const open = Effect.fn("VmUserMcp.open")(function* (
    threadId: ThreadId,
    name: string,
    transport: McpStdioTransport,
    key: string,
  ) {
    // An empty folder of its own: a VM thread has no host checkout for it to work in.
    const cwd = yield* fs.makeTempDirectory({ prefix: "t3-vm-mcp-" }).pipe(Effect.orDie);
    const removeCwd = () => void run(fs.remove(cwd, { recursive: true }).pipe(Effect.ignore));
    let opened: Bridge | undefined;
    const bridge = yield* Effect.tryPromise({
      try: () =>
        openBridge({
          key,
          transport,
          cwd,
          now: () => clock.currentTimeMillisUnsafe(),
          onClosed: () => {
            if (opened !== undefined) forget(threadId, name, opened);
          },
          onEnded: (ended) =>
            void run(Effect.logWarning("vm.user-mcp.ended", { threadId, name, ...ended })),
        }),
      catch: (cause) => new VmUserMcpStartError({ server: name, cause }),
    }).pipe(Effect.tapError(() => Effect.sync(removeCwd)));
    opened = bridge;
    running.add(bridge);
    void bridge.exited.then(() => {
      running.delete(bridge);
      removeCwd();
    });
    const id = idOf(threadId, name);
    const sessions = bridges.get(id) ?? new Set<Bridge>();
    bridges.set(id, sessions.add(bridge));
    // Started after it is listed, and the VM's state comes current first: a stop can't slip between.
    run(
      Effect.raceFirst(
        options.vmStopped(threadId).pipe(Effect.andThen(Effect.sync(bridge.close))),
        Effect.promise(() => bridge.exited),
      ),
    );
    // A settings change while it started was checked against the bridges listed before it.
    const now = yield* options.allowed(threadId, name);
    if (now === undefined || transportKey(now) !== key) {
      bridge.close();
      return undefined;
    }
    return bridge;
  });

  /** A new session: one start at a time, with the processes of sessions that are over signalled first. */
  const start = Effect.fn("VmUserMcp.start")(function* (
    threadId: ThreadId,
    name: string,
    transport: McpStdioTransport,
  ) {
    const state = slot(threadId, name);
    return yield* state.lock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        state.starts = state.starts.filter((at) => now - at < START_WINDOW_MS);
        if (state.starts.length >= STARTS_PER_WINDOW) return TOO_MANY_STARTS;
        if (!makeRoom(threadId, name, now)) return TOO_MANY_SESSIONS;
        state.starts.push(now);
        // A guest hanging up mid-start must not leave a process nobody tracks.
        return yield* Effect.uninterruptible(
          open(threadId, name, transport, transportKey(transport)),
        );
      }),
    );
  });

  const serve = Effect.fn("VmUserMcp.serve")(function* (
    threadId: ThreadId,
    name: string,
    transport: McpStdioTransport,
    input: Parameters<VmUserMcpHandler>[0],
  ) {
    let bridge = sessionsOf(threadId, name).find(
      ({ sessionId }) => sessionId === input.request.headers["mcp-session-id"],
    );
    if (isInitialize(input.body)) {
      const valid = yield* Effect.promise(() => validInitialize(input.request, input.body));
      if (!valid) return yield* answerJson(input.response, 400, INVALID_INITIALIZE);
      const started = yield* start(threadId, name, transport);
      if (typeof started === "string") return yield* answerJson(input.response, 429, started);
      bridge = started;
    } else if (bridge !== undefined && bridge.key !== transportKey(transport)) {
      bridge.close();
      bridge = undefined;
    }
    if (bridge === undefined) return yield* answerJson(input.response, 404, SESSION_NOT_FOUND);
    const serving = bridge;
    yield* Effect.promise(() => serving.serve(input.request, input.response, input.body));
  });

  const recheck = Effect.fn("VmUserMcp.recheck")(function* () {
    // Listed first: closing a bridge removes it from the map.
    const open = Array.from(bridges, ([id, sessions]) => {
      const [threadId = "", name = ""] = id.split("\u0000");
      return { threadId: ThreadId.make(threadId), name, sessions: [...sessions] };
    });
    yield* Effect.forEach(
      open,
      Effect.fnUntraced(function* ({ threadId, name, sessions }) {
        const transport = yield* options
          .allowed(threadId, name)
          .pipe(Effect.catchCause(() => Effect.undefined));
        for (const bridge of sessions) {
          if (transport === undefined || transportKey(transport) !== bridge.key) bridge.close();
        }
      }),
      { concurrency: "unbounded", discard: true },
    );
  });
  yield* options.policyChanges.pipe(Stream.runForEach(recheck), Effect.forkScoped);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const open = [...running];
      for (const bridge of open) bridge.close();
      yield* Effect.forEach(open, (bridge) => Effect.promise(() => bridge.exited), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.timeout(KILL_AFTER_MS), Effect.ignore);
      for (const bridge of open) bridge.kill();
    }),
  );

  return {
    handler: Effect.fn("VmUserMcp.handler")(function* (threadId: ThreadId, name: string) {
      const transport = yield* options.allowed(threadId, name);
      if (transport === undefined) {
        for (const bridge of sessionsOf(threadId, name)) bridge.close();
        return undefined;
      }
      return ((input) =>
        serve(threadId, name, transport, input).pipe(
          Effect.catchTags({
            VmUserMcpStartError: (error) =>
              Effect.logWarning("vm.user-mcp.start-failed", {
                threadId,
                name,
                cause: error.cause,
              }).pipe(
                Effect.andThen(
                  answerJson(input.response, 502, jsonRpcError(-32603, error.message)),
                ),
              ),
          }),
        )) satisfies VmUserMcpHandler;
    }),
  };
});

const VM_NOT_RUNNING = new Set<VmState["status"]>(["stopping", "stopped", "absent"]);

/**
 * A server a thread may use: opted into VM threads and on for the thread now, with the config its
 * session resolved (secrets and `${VAR}` references filled in). Anything unreadable refuses it.
 */

export const layer = Layer.effect(
  VmUserMcp,
  Effect.gen(function* () {
    const vmAccess = yield* VmAccess.VmAccess;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const vms = yield* VmRuntime;
    const projections = yield* ProjectionStoreV2;
    const loginProcesses = yield* VmLoginProcesses;
    return yield* make({
      allowed: Effect.fn("VmUserMcp.allowed")(
        function* (threadId: ThreadId, name: string) {
          const resolved = yield* vmAccess.forThread(threadId);
          if (resolved?.access.mcpServers.has(name) !== true) return undefined;
          const server = (yield* sessions.read(threadId))?.tools?.servers.find(
            (candidate) => candidate.name === name,
          );
          return server?.transport.type === "stdio" ? server.transport : undefined;
        },
        Effect.orElseSucceed(() => undefined),
      ),
      vmStopped: (threadId) =>
        // An agent in a login VM goes on without its thread's VM.
        loginProcesses.ended(threadId) ??
        vmIdOf(threadId).pipe(
          Effect.provideService(ProjectionStoreV2, projections),
          Effect.flatMap((vmId) =>
            vms.state(vmId).pipe(
              // `starting` is left out: a restored guest's Claude already runs while it resumes.
              Stream.filter((state) => VM_NOT_RUNNING.has(state.status)),
              Stream.take(1),
              Stream.runDrain,
            ),
          ),
          // A thread that can't be read gets none.
          Effect.ignore,
        ),
      policyChanges: vmAccess.changes,
    });
  }),
);
