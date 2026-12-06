// @effect-diagnostics nodeBuiltinImport:off - Node parses the guest's HTTP/1.1 (Effect's HTTP server has no CONNECT) and carries its tunnels.
/**
 * The only way out of a guest. Every guest connection on the proxy vsock port lands here; a
 * request is answered by a route (`*.t3.internal`) or, for `CONNECT host:443`, by a tunnel to an
 * allowlisted host. Everything else gets a 403 and a blocked-request event.
 */
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  isVmInternalHostName,
  normalizeVmHostName,
  type ThreadId,
  VM_HOST_NAME_MAX_LENGTH,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLocalAddress } from "@t3tools/shared/localAddress";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { answerText, pipeUpstream } from "./http.ts";
import { GIT_ROUTE_HOST, makeGitRoute, servedGitDirectory } from "./gitRoute.ts";
import type { VmProxyConnection, VmThreadRepository } from "./VmRuntime.ts";

export { VM_GIT_REMOTE_URL } from "./gitRoute.ts";

/** A host credential the provider route adds to the guest's API requests. It never reaches the guest. */
export type VmProviderCredential =
  | { readonly type: "oauth"; readonly accessToken: string }
  | { readonly type: "apiKey"; readonly apiKey: string };

/** What a thread's guest may reach, read again for every request. */
export interface VmNetworkPolicy {
  /** Hosts a `CONNECT host:443` may reach: exact names, or `*.example.com` for its subdomains. */
  readonly allowlist: ReadonlyArray<string>;
  /**
   * The credential for the provider route; undefined when the host has none (the route answers
   * 401). `refresh` asks for a renewed one after the provider rejected the last.
   */
  readonly providerCredential: (input: {
    readonly refresh: boolean;
  }) => Effect.Effect<VmProviderCredential | undefined>;
  /** What `git.t3.internal` serves; undefined when the thread's project has no repository. */
  readonly git: VmGitRepository | undefined;
  /** Where `mcp.t3.internal` goes; read for every request, since the token rotates. */
  readonly mcp: () => Effect.Effect<VmMcpTarget | undefined>;
}

/** The thread's T3 MCP endpoint on the host and the `Authorization` it takes. Neither reaches the guest. */
export interface VmMcpTarget {
  readonly endpoint: string;
  readonly authorization: string;
}

export interface VmGitRepository {
  /** The project's directory; the repository it is in is served. */
  readonly workspaceRoot: string;
  /** The one branch the guest may push, `refs/heads/<branch>`; null refuses every push. */
  readonly branch: string | null;
}

export interface VmBlockedRequest {
  readonly threadId: ThreadId;
  readonly hostname: string;
  readonly method: string;
}

export interface VmResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export interface VmProviderOrigin {
  readonly host: string;
  readonly port: number;
  /** The CA certificate (PEM) to trust instead of the system's. */
  readonly ca?: string;
}

export interface VmProxyOptions {
  readonly policy: (threadId: ThreadId) => Effect.Effect<VmNetworkPolicy>;
  /** Resolves a CONNECT target. Defaults to the system resolver. */
  readonly lookup?: (hostname: string) => Effect.Effect<ReadonlyArray<VmResolvedAddress>>;
  /** Where the provider route sends requests. Defaults to the Anthropic API; tests use a local server. */
  readonly providerOrigin?: VmProviderOrigin;
  /** Opens a CONNECT tunnel's upstream to the addresses already checked. */
  readonly dial?: (input: {
    readonly hostname: string;
    readonly port: number;
    readonly addresses: ReadonlyArray<VmResolvedAddress>;
  }) => NodeNet.Socket;
  /**
   * The host environment the push to origin runs with (credential helpers, ssh agent); nothing
   * else the guest drives sees it. Defaults to the server's own.
   */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Connections one VM may hold open at once. Defaults to `MAX_CONNECTIONS_PER_VM`. */
  readonly maxConnectionsPerVm?: number;
}

export interface VmProxy {
  readonly handle: (connection: VmProxyConnection) => Effect.Effect<void>;
  /** Every denial, as it happens. Events published while nobody subscribes are dropped. */
  readonly blocked: Stream.Stream<VmBlockedRequest>;
  /** What the git route serves the thread now; `undefined` without a repository or a branch. */
  readonly repository: (threadId: ThreadId) => Effect.Effect<VmThreadRepository | undefined>;
}

// Bounded so a guest that floods denials cannot grow host memory; the oldest events go first.
const BLOCKED_EVENT_BUFFER = 1024;

/**
 * Each guest connection holds a host socket, and a tunnel or route a second one upstream, for as
 * long as the guest keeps it open. Far above what a package manager opens at once.
 */
const MAX_CONNECTIONS_PER_VM = 512;
const tooManyConnections = (max: number) =>
  `This VM thread already has ${max} connections open through T3 Code's proxy. Close some and try again.\n`;

/** Lower case, no trailing dot or IPv6 brackets; anything that is not a plain host name is reported as such. */
const normalizeHostname = (hostname: string): string => {
  const trimmed = normalizeVmHostName(hostname);
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return /^[a-z0-9._:-]+$/u.test(bare) && bare.length <= VM_HOST_NAME_MAX_LENGTH
    ? bare
    : "(invalid host)";
};

/** The host a request is for: the absolute-form target's, else the Host header's. */
const requestTarget = (request: NodeHttp.IncomingMessage): URL | undefined => {
  const target = request.url ?? "";
  try {
    if (target.startsWith("/")) {
      const host = request.headers.host;
      return host === undefined ? undefined : new URL(target, `http://${host}`);
    }
    const url = new URL(target);
    return url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
};

const TUNNEL_PORT = 443;

/** Exact names, or `*.example.com` for any name below example.com (not example.com itself). */
const isAllowlisted = (allowlist: ReadonlyArray<string>, hostname: string) =>
  allowlist.some((entry) => {
    const pattern = normalizeVmHostName(entry);
    return pattern.startsWith("*.")
      ? hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1
      : hostname === pattern;
  });

/** `host:port` from a CONNECT request line, IPv6 hosts in brackets. */
const connectTarget = (authority: string) => {
  const match = /^(\[[^\]]*\]|[^:]*):(\d{1,5})$/u.exec(authority);
  return match === null ? undefined : { hostname: match[1]!, port: Number(match[2]) };
};

const systemLookup = (hostname: string) =>
  Effect.promise((): Promise<ReadonlyArray<VmResolvedAddress>> =>
    NodeDnsPromises.lookup(hostname, { all: true, verbatim: true }).catch(() => []),
  );

// Only the checked addresses, all of them, so a broken IPv6 route does not block IPv4.
const systemDial = (input: {
  readonly hostname: string;
  readonly port: number;
  readonly addresses: ReadonlyArray<VmResolvedAddress>;
}) =>
  NodeNet.connect({
    host: input.hostname,
    port: input.port,
    autoSelectFamily: true,
    lookup: (_host, options, callback) => {
      const first = input.addresses[0]!;
      if (options.all) callback(null, [...input.addresses]);
      else callback(null, first.address, first.family);
    },
  });

const forbiddenBody = (refused: string) => `Blocked by T3 Code's VM network policy: ${refused}.\n`;
const unreachable = (hostname: string) => `${hostname} is not reachable from this VM thread`;

const rawResponse = (status: string, text: string) =>
  `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;

export interface RouteRequest {
  readonly threadId: ThreadId;
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  /** The request's target with its path normalized (`..` and `%2e` segments resolved). */
  readonly target: URL;
  /** Answers 403, saying what was refused (default: the whole host), and reports the request. */
  readonly deny: (refused?: string) => Effect.Effect<void>;
}

export type Route = (input: RouteRequest) => Effect.Effect<void>;

const PROVIDER_ROUTE_HOST = "api.t3.internal";
const ANTHROPIC_API_ORIGIN: VmProviderOrigin = { host: "api.anthropic.com", port: 443 };
const PROVIDER_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
const OAUTH_BETA = "oauth-2025-04-20";
// The Messages API's own request size limit.
const MAX_PROVIDER_REQUEST_BYTES = 32 * 1024 * 1024;
const SIGNED_OUT_MESSAGE =
  "T3 Code has no Claude sign-in on its host for this thread's provider. Sign in to Claude on the T3 Code host, or check the provider's credentials, then try again.";

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
// Besides hop-by-hop headers: the guest's own (placeholder) auth, its cookies, and what Node sets.
const GUEST_REQUEST_HEADERS = ["authorization", "x-api-key", "cookie", "host", "content-length"];

const withoutHopByHop = (
  headers: NodeHttp.IncomingHttpHeaders,
  also: ReadonlyArray<string> = [],
): NodeHttp.OutgoingHttpHeaders => {
  const connection = headers.connection ?? "";
  const dropped = new Set([
    ...HOP_BY_HOP_HEADERS,
    ...also,
    ...connection.split(",").map((name) => name.trim().toLowerCase()),
  ]);
  const kept: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !dropped.has(name)) kept[name] = value;
  }
  return kept;
};

const providerRequestHeaders = (
  request: NodeHttp.IncomingMessage,
  body: Buffer,
  credential: VmProviderCredential,
): NodeHttp.OutgoingHttpHeaders => {
  const headers = withoutHopByHop(request.headers, GUEST_REQUEST_HEADERS);
  headers["content-length"] = body.length;
  if (credential.type === "apiKey") {
    headers["x-api-key"] = credential.apiKey;
    return headers;
  }
  headers.authorization = `Bearer ${credential.accessToken}`;
  const betas = [request.headers["anthropic-beta"] ?? []].flat().join(",");
  if (!betas.split(",").some((beta) => beta.trim() === OAUTH_BETA)) {
    headers["anthropic-beta"] = betas ? `${betas},${OAUTH_BETA}` : OAUTH_BETA;
  }
  return headers;
};

const sameCredential = (left: VmProviderCredential, right: VmProviderCredential) =>
  left.type === "oauth"
    ? right.type === "oauth" && left.accessToken === right.accessToken
    : right.type === "apiKey" && left.apiKey === right.apiKey;

/** The whole request body, or undefined once it passes `limit`. */
const readBody = (request: NodeHttp.IncomingMessage, limit: number) =>
  Effect.callback<Buffer | undefined>((resume) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.removeAllListeners("data");
        resume(Effect.undefined);
      } else chunks.push(chunk);
    });
    request.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))));
    request.on("error", () => resume(Effect.undefined));
  });

const MCP_ROUTE_HOST = "mcp.t3.internal";
// The MCP endpoint only: the server's `/oauth*`, `/.well-known/*` and upload routes stay unreachable.
const MCP_PATH = "/mcp";
/** Where a guest reaches its thread's T3 MCP session. */
export const VM_MCP_URL = `http://${MCP_ROUTE_HOST}${MCP_PATH}`;
const MCP_METHODS = new Set(["GET", "POST", "DELETE"]);
// Requests to the tools a VM thread has are small; responses stream.
const MAX_MCP_REQUEST_BYTES = 4 * 1024 * 1024;

/**
 * Besides hop-by-hop headers and the guest's own auth and cookies: `Origin` (which `/mcp`
 * refuses) and the headers that change how T3 reads a request (`t3-*`, forwarding).
 */
const mcpRequestHeaders = (headers: NodeHttp.IncomingHttpHeaders) => {
  const kept = withoutHopByHop(headers, [...GUEST_REQUEST_HEADERS, "origin", "forwarded"]);
  for (const name of Object.keys(kept)) {
    if (name.startsWith("t3-") || name.startsWith("x-forwarded-")) delete kept[name];
  }
  return kept;
};

const errorJson = (type: string, message: string) =>
  JSON.stringify({ type: "error", error: { type, message } });

/** An Anthropic-shaped error the CLI shows as is; the connection closes after it. */
const answerJson = (
  response: NodeHttp.ServerResponse,
  status: number,
  type: string,
  message: string,
) =>
  Effect.sync(() => {
    if (response.headersSent) return void response.destroy();
    const text = errorJson(type, message);
    response.shouldKeepAlive = false;
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    response.end(text);
  });

export const make = Effect.fnUntraced(function* (
  options: VmProxyOptions,
): Effect.fn.Return<VmProxy, never, Scope.Scope | FileSystem.FileSystem | Path.Path> {
  const lookup = options.lookup ?? systemLookup;
  const dial = options.dial ?? systemDial;
  const blockedEvents = yield* PubSub.sliding<VmBlockedRequest>(BLOCKED_EVENT_BUFFER);
  const run = yield* FiberSet.makeRuntime<never>();
  const threads = new WeakMap<object, Pick<VmProxyConnection, "threadId" | "holdsVm">>();

  const report = (threadId: ThreadId, hostname: string, method: string) =>
    PubSub.publish(blockedEvents, { threadId, hostname, method });

  const deny = Effect.fn("VmProxy.deny")(function* (input: {
    readonly threadId: ThreadId;
    readonly hostname: string;
    readonly method: string;
    readonly response: NodeHttp.ServerResponse;
    readonly refused?: string | undefined;
  }) {
    yield* report(input.threadId, input.hostname, input.method);
    const text = forbiddenBody(input.refused ?? unreachable(input.hostname));
    input.response.writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    input.response.end(text);
  });

  const providerOrigin = options.providerOrigin ?? ANTHROPIC_API_ORIGIN;
  const providerAgent = new NodeHttps.Agent({
    keepAlive: true,
    ...(providerOrigin.ca === undefined ? {} : { ca: providerOrigin.ca }),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => providerAgent.destroy()));

  const sendToProvider = Effect.fn("VmProxy.sendToProvider")(function* (input: {
    readonly request: NodeHttp.IncomingMessage;
    readonly target: URL;
    readonly body: Buffer;
    readonly credential: VmProviderCredential;
  }) {
    return yield* Effect.callback<NodeHttp.IncomingMessage, Error>((resume) => {
      const upstream = NodeHttps.request(
        {
          host: providerOrigin.host,
          port: providerOrigin.port,
          method: "POST",
          path: `${input.target.pathname}${input.target.search}`,
          headers: providerRequestHeaders(input.request, input.body, input.credential),
          agent: providerAgent,
        },
        (answer) => resume(Effect.succeed(answer)),
      );
      upstream.on("error", (error) => resume(Effect.fail(error)));
      upstream.end(input.body);
      return Effect.sync(() => upstream.destroy());
    });
  });

  // Plain HTTP from the guest, re-sent over TLS with the host's credential. Only the Messages API:
  // the token the host holds can also mint API keys and read the account.
  const providerRoute: Route = Effect.fn("VmProxy.providerRoute")(
    function* ({ threadId, request, response, target, deny }: RouteRequest) {
      if (request.method !== "POST" || !PROVIDER_PATHS.has(target.pathname)) {
        return yield* deny(`${target.hostname} only answers the Messages API`);
      }
      const body = yield* readBody(request, MAX_PROVIDER_REQUEST_BYTES);
      if (body === undefined) {
        return yield* answerJson(response, 413, "request_too_large", "The request is too large.");
      }
      const policy = yield* options.policy(threadId);
      const credential = yield* policy.providerCredential({ refresh: false });
      if (credential === undefined) {
        return yield* answerJson(response, 401, "authentication_error", SIGNED_OUT_MESSAGE);
      }
      let answer = yield* sendToProvider({ request, target, body, credential });
      // A 401 means the request was not processed, so it is safe to send again once.
      if (answer.statusCode === 401) {
        const renewed = yield* policy.providerCredential({ refresh: true });
        if (renewed !== undefined && !sameCredential(renewed, credential)) {
          answer.resume();
          answer = yield* sendToProvider({ request, target, body, credential: renewed });
        }
      }
      response.writeHead(
        answer.statusCode ?? 502,
        answer.statusMessage,
        withoutHopByHop(answer.headers),
      );
      pipeUpstream(answer, response);
    },
    (effect, { response }) =>
      effect.pipe(
        Effect.catch(() =>
          answerJson(response, 502, "api_error", "T3 Code could not reach the provider API."),
        ),
      ),
  );

  const mcpAgent = new NodeHttp.Agent({ keepAlive: true });
  yield* Effect.addFinalizer(() => Effect.sync(() => mcpAgent.destroy()));

  // The thread's own T3 MCP session, with the token T3 holds for it; the guest sends none.
  const mcpRoute: Route = Effect.fn("VmProxy.mcpRoute")(
    function* ({ threadId, request, response, target, deny }: RouteRequest) {
      if (target.pathname !== MCP_PATH || !MCP_METHODS.has(request.method ?? "")) {
        return yield* deny(`${target.hostname} only answers T3 Code's MCP endpoint`);
      }
      const body = yield* readBody(request, MAX_MCP_REQUEST_BYTES);
      if (body === undefined) {
        return yield* answerText(response, 413, "The request is too large.\n");
      }
      const mcp = yield* (yield* options.policy(threadId)).mcp();
      if (mcp === undefined || !URL.canParse(mcp.endpoint)) {
        return yield* answerText(response, 503, "This thread has no T3 Code MCP session.\n");
      }
      const answer = yield* Effect.callback<NodeHttp.IncomingMessage, Error>((resume) => {
        const upstream = NodeHttp.request(
          new URL(mcp.endpoint),
          {
            method: request.method,
            headers: {
              ...mcpRequestHeaders(request.headers),
              authorization: mcp.authorization,
              "content-length": body.length,
            },
            agent: mcpAgent,
          },
          (answer) => resume(Effect.succeed(answer)),
        );
        upstream.on("error", (error) => resume(Effect.fail(error)));
        upstream.end(body);
        return Effect.sync(() => upstream.destroy());
      });
      response.writeHead(
        answer.statusCode ?? 502,
        answer.statusMessage,
        withoutHopByHop(answer.headers, ["set-cookie"]),
      );
      pipeUpstream(answer, response);
    },
    (effect, { response }) =>
      effect.pipe(
        Effect.catch(() => answerText(response, 502, "T3 Code could not reach its MCP server.\n")),
      ),
  );

  const hostEnv = options.hostEnv ?? (yield* HostProcess.Environment);
  const routes = new Map<string, Route>([
    [PROVIDER_ROUTE_HOST, providerRoute],
    [GIT_ROUTE_HOST, yield* makeGitRoute({ policy: options.policy, hostEnv })],
    [MCP_ROUTE_HOST, mcpRoute],
  ]);

  const onRequest = Effect.fn("VmProxy.onRequest")(function* (
    threadId: ThreadId,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) {
    const target = requestTarget(request);
    const hostname = target === undefined ? "(invalid host)" : normalizeHostname(target.hostname);
    const method = request.method ?? "";
    const denyRequest = (refused?: string) =>
      deny({ threadId, hostname, method, response, refused });
    const route = routes.get(hostname);
    if (target === undefined || route === undefined) return yield* denyRequest();
    yield* route({ threadId, request, response, target, deny: denyRequest });
  });

  const onConnect = Effect.fn("VmProxy.onConnect")(function* (
    threadId: ThreadId,
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) {
    const target = connectTarget(request.url ?? "");
    const hostname = target === undefined ? "(invalid host)" : normalizeHostname(target.hostname);
    const refuse = (status: string, text: string) =>
      Effect.sync(() => void socket.end(rawResponse(status, text)));
    const forbid = report(threadId, hostname, "CONNECT").pipe(
      Effect.andThen(refuse("403 Forbidden", forbiddenBody(unreachable(hostname)))),
    );
    if (
      target === undefined ||
      target.port !== TUNNEL_PORT ||
      NodeNet.isIP(hostname) !== 0 ||
      isVmInternalHostName(hostname)
    ) {
      return yield* forbid;
    }
    const policy = yield* options.policy(threadId);
    if (!isAllowlisted(policy.allowlist, hostname)) return yield* forbid;
    // Resolve once and dial only what passed the check, so a rebinding answer can't slip in.
    const addresses = yield* lookup(hostname);
    if (addresses.length === 0) {
      return yield* refuse("502 Bad Gateway", `T3 Code could not resolve ${hostname}.\n`);
    }
    if (addresses.some(({ address, family }) => isLocalAddress(address, family))) {
      return yield* forbid;
    }
    const upstream = dial({ hostname, port: TUNNEL_PORT, addresses });
    let established = false;
    upstream.once("connect", () => {
      established = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (established) return void socket.destroy();
      socket.end(rawResponse("502 Bad Gateway", `T3 Code could not connect to ${hostname}.\n`));
    });
    upstream.once("close", () => {
      if (established) socket.destroy();
    });
    socket.once("close", () => upstream.destroy());
    socket.on("error", () => upstream.destroy());
  });

  const server = NodeHttp.createServer();
  server.on("request", (request, response) => {
    const connection = threads.get(request.socket);
    if (connection === undefined) return void response.destroy();
    // Only the VM's Claude talks MCP, and its lease covers that; its open subscription stream
    // must not keep a VM it sleeps in running.
    const target = requestTarget(request);
    connection.holdsVm(
      target === undefined || normalizeHostname(target.hostname) !== MCP_ROUTE_HOST,
    );
    run(onRequest(connection.threadId, request, response));
  });
  server.on("connect", (request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head) => {
    const connection = threads.get(socket);
    if (connection === undefined) return void socket.destroy();
    connection.holdsVm(true);
    run(onConnect(connection.threadId, request, socket, head));
  });

  const maxConnections = options.maxConnectionsPerVm ?? MAX_CONNECTIONS_PER_VM;
  const openConnections = new Map<ThreadId, number>();

  const handle = Effect.fn("VmProxy.handle")(function* ({ threadId, holdsVm }: VmProxyConnection) {
    const netSocket = yield* Effect.serviceOption(NodeSocket.NetSocket);
    if (Option.isNone(netSocket)) return;
    const socket = netSocket.value;
    if (socket.closed) return;
    const open = openConnections.get(threadId) ?? 0;
    if (open >= maxConnections) {
      // Drops what the guest already sent, so closing doesn't reset the answer away.
      socket.resume();
      socket.end(rawResponse("503 Service Unavailable", tooManyConnections(maxConnections)));
      return;
    }
    openConnections.set(threadId, open + 1);
    // On the socket's own close, so a slot frees before the guest sees the connection end.
    socket.once("close", () => {
      const left = (openConnections.get(threadId) ?? 1) - 1;
      if (left === 0) openConnections.delete(threadId);
      else openConnections.set(threadId, left);
    });
    threads.set(socket, { threadId, holdsVm });
    yield* Effect.callback<void>((resume) => {
      const closed = () => resume(Effect.void);
      socket.once("close", closed);
      server.emit("connection", socket);
      socket.resume();
      return Effect.sync(() => {
        socket.off("close", closed);
        socket.destroy();
      });
    });
  });

  const repository = Effect.fn("VmProxy.repository")(function* (threadId: ThreadId) {
    const { git } = yield* options.policy(threadId);
    if (git === undefined || git.branch === null) return undefined;
    const gitDirectory = yield* servedGitDirectory(git.workspaceRoot, hostEnv);
    return gitDirectory === undefined ? undefined : { gitDirectory, branch: git.branch };
  });

  return {
    handle,
    blocked: Stream.fromPubSub(blockedEvents),
    repository,
  };
});
