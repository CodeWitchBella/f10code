// oxlint-disable effecttsgo/node-builtin-import -- Node parses the guest's HTTP/1.1 (Effect's HTTP server has no CONNECT) and carries its tunnels.
/**
 * The only way out of a guest. A request is answered by a route (`*.t3.internal`), a tunnel to an
 * allowlisted host for `CONNECT host:443`, or, for a host with a credential or one that is download
 * only, by ending the guest's TLS with the proxy's CA and re-sending what may pass, with the
 * credential. The rest get a 403 and an event.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  allowsNpmAudit,
  isVmInternalHostName,
  normalizeVmHostName,
  type VmId,
  VM_HOST_NAME_MAX_LENGTH,
  type VmDownloadAccess,
  vmHostMatches,
  vmHostReach,
  type VmReachableHosts,
  type VmSetup,
} from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLocalAddress } from "@t3tools/shared/localAddress";
import { vmPageBlockedHosts, vmPageHosts } from "@t3tools/shared/pageNetwork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { withoutReflectedCredential } from "./credentialRedaction.ts";
import { CODEX_WEBSOCKET_AUTHORITY, makeCodexRoute, VM_CODEX_ROUTE_HOST } from "./codexRoute.ts";
import {
  answerText,
  GUEST_REQUEST_HEADERS,
  MAX_COMPARED_BODY_BYTES,
  pipeUpstream,
  readBody,
  withoutHopByHop,
} from "./http.ts";
import { GIT_ROUTE_HOST, makeGitRoute, servedGitDirectory } from "./gitRoute.ts";
import {
  makeProviderUpstream,
  type VmClaudeCredential,
  type VmCodexCredential,
  type VmProviderOrigin,
  VmProxyUpstreamError,
  type VmRefusedCredential,
} from "./providerUpstream.ts";
import { generateLeafKey, issueLeaf, makeCa, type VmProxyCa } from "./proxyCa.ts";
import { loginVmInstance, type VmProxyConnection, type VmThreadRepository } from "./VmRuntime.ts";

export { VM_CODEX_API_URL, VM_CODEX_CHATGPT_URL, VM_CODEX_OPENAI_URL } from "./codexRoute.ts";
export { VM_GIT_REMOTE_URL } from "./gitRoute.ts";
export { generateLeafKey, issueLeaf, loadOrCreateCa, type VmProxyCa } from "./proxyCa.ts";

// Defined in every server bundle, so only a server run from source keeps the replay branch.
declare const __F10_SERVER_BUNDLE__: true | undefined;

export type { VmProviderOrigin } from "./providerUpstream.ts";

/** A host credential for the thread's own provider. Each provider's route takes only its own kind. */
export type VmProviderCredential = VmClaudeCredential | VmCodexCredential | VmRefusedCredential;

/** What a thread's guest may reach with `CONNECT host:443` and more, read again for every request. */
export interface VmNetworkPolicy extends VmReachableHosts {
  /**
   * Headers added to requests for allowlisted hosts, which are intercepted to add them. An exact
   * name wins over a wildcard, and a longer wildcard over a shorter one.
   */
  readonly credentials: ReadonlyArray<VmHostCredential>;
  /**
   * The credential for the provider route; undefined when the host has none (the route answers
   * 401). `refresh` asks for a renewed one after the provider rejected the last; `rejected` is
   * its secret, since the host may have a newer one by then.
   */
  readonly providerCredential: (input: {
    readonly refresh: boolean;
    readonly rejected?: string;
  }) => Effect.Effect<VmProviderCredential | undefined>;
  /** What `git.t3.internal` serves; undefined when the thread's project has no repository. */
  readonly git: VmGitRepository | undefined;
  /** The thread's T3 MCP session; read for every request, since the token rotates. */
  readonly mcp: () => Effect.Effect<VmMcpSession | undefined>;
  /**
   * The user's MCP server `name` as the thread may reach it now, bridged on the host; undefined
   * (or no function) refuses it. Read for every request, so turning a server off applies at once.
   */
  readonly userMcp?: (name: string) => Effect.Effect<VmUserMcpHandler | undefined>;
  /**
   * The thread's project and its settings' VM setup. Not a network rule: it is read with the
   * thread's other project settings, from the server's settings only.
   */
  readonly setup?: {
    readonly projectId: string;
    readonly settings: VmSetup;
    /** The thread's network or credentials differ from its project's settings. */
    readonly ownAccess?: boolean;
  };
}

/** A header the proxy adds to a host's requests; its value never reaches the guest. */
export interface VmHostCredential {
  /** An exact host name, or `*.example.com` for the names below it. */
  readonly host: string;
  /** Absent: the thread goes without one here, also where a wider entry has one. */
  readonly header?: { readonly name: string; readonly value: string };
  /** Given to this VM alone: its setup, whose image others can get, goes without it. */
  readonly vmOnly?: boolean | undefined;
}

/** The `Authorization` of the thread's T3 MCP session. It never reaches the guest. */
export interface VmMcpSession {
  readonly authorization: string;
}

/**
 * Answers one guest request to T3's MCP server. `headers` are the ones to act on: the guest's
 * without its credentials, with the thread's. Nothing else of `request` may be trusted.
 */
export type VmMcpServe = (input: {
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly headers: NodeHttp.OutgoingHttpHeaders;
  readonly body: Buffer<ArrayBuffer>;
}) => Effect.Effect<void>;

/**
 * Answers one guest request to a user MCP server the thread may use. `body` is the parsed JSON of
 * a POST, else undefined. The guest sent no credential, and the handler adds none to its answer.
 */
export type VmUserMcpHandler = (input: {
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly body: unknown;
}) => Effect.Effect<void>;

/** What a login VM may reach. Its threads share it, so a token says which one's process is asking. */
export interface VmLoginNetwork {
  readonly hosts: ReadonlyArray<string>;
  /** The running process whose token an `Authorization` header holds. */
  readonly process: (
    authorization: string | undefined,
  ) => { readonly threadId: ThreadId; readonly work: VmUserMcpHandler } | undefined;
}
const NO_LOGIN_NETWORK: VmLoginNetwork = { hosts: [], process: () => undefined };

/** Answers one Messages API request from a script, in place of the provider. */
export type VmProviderReplay = (input: {
  /** `/v1/messages` or `/v1/messages/count_tokens`. */
  readonly path: string;
  readonly body: Buffer;
  readonly response: NodeHttp.ServerResponse;
}) => Effect.Effect<void>;

export interface VmGitRepository {
  /** The project's directory; the repository it is in is served. */
  readonly workspaceRoot: string;
  /** The thread's branch, which a new VM starts on. */
  readonly branch: string | null;
  /** Whether the thread's VM has this commit, so that its push may drop it from a branch. */
  readonly guestHasCommit: (commit: string) => Effect.Effect<boolean>;
}

export interface VmBlockedRequest {
  readonly threadId: ThreadId;
  readonly hostname: string;
  readonly method: string;
  /** The host is one the thread may reach, but only for downloads. */
  readonly reason?: "download-only" | undefined;
  /** With `download-only`: Git asked. */
  readonly git?: true | undefined;
}

export interface VmResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export interface VmProxyOptions {
  /**
   * The thread a request from a VM counts as: the one it claims to be from, or without a claim the
   * VM's first. Undefined, which refuses it, for a claim that names none of this VM's threads.
   */
  readonly thread: (vmId: VmId, claim: string | undefined) => Effect.Effect<ThreadId | undefined>;
  readonly policy: (threadId: ThreadId) => Effect.Effect<VmNetworkPolicy>;
  /** A login VM's own network; without one it reaches nothing. */
  readonly login?: (instanceId: string) => VmLoginNetwork | undefined;
  /** What answers `mcp.t3.internal/mcp`; without it no thread has a T3 MCP session. */
  readonly serveMcp?: VmMcpServe;
  /**
   * Dev servers run from source only; server bundles drop it. The thread's replay, undefined for
   * a normal thread, asked for each provider request before anything reads a credential.
   * `unknown` refuses the request: a thread that might be a replay must not reach the provider.
   */
  readonly replay?: (threadId: ThreadId) => Effect.Effect<VmProviderReplay | "unknown" | undefined>;
  /** Resolves a CONNECT target. Defaults to the system resolver. */
  readonly lookup?: (hostname: string) => Effect.Effect<ReadonlyArray<VmResolvedAddress>>;
  /** Where the provider route sends requests. Defaults to the Anthropic API; tests use a local server. */
  readonly providerOrigin?: VmProviderOrigin;
  /** The same for Codex's route. Defaults to ChatGPT. */
  readonly codexOrigin?: VmProviderOrigin;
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
  /** Signs intercepted hosts' certificates. Defaults to a new CA, which only this proxy's guests can learn. */
  readonly ca?: VmProxyCa;
  /** CA certificates (PEM) to check intercepted hosts against instead of the system's; for tests. */
  readonly upstreamCa?: string;
}

export interface VmProxy {
  readonly handle: (connection: VmProxyConnection) => Effect.Effect<void>;
  /** Every denial, as it happens. Events published while nobody subscribes are dropped. */
  readonly blocked: Stream.Stream<VmBlockedRequest>;
  /** What the git route serves the VM's first thread now; `undefined` without a repository or a branch. */
  readonly repository: (vmId: VmId) => Effect.Effect<VmThreadRepository | undefined>;
  /**
   * Closes the open connections to hosts their thread may no longer reach, those that sent a
   * credential the host no longer gets, and those that may be uploading to a host that is now
   * download only. Run it after a change to any policy.
   */
  readonly recheck: Effect.Effect<void>;
  /** Fetches the branches of a project's remote, unless that just happened; waits a while at most. */
  readonly refreshBranches: (workspaceRoot: string) => Effect.Effect<void>;
}

export class VmPageProxyError extends Schema.TaggedError<VmPageProxyError>()("VmPageProxyError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The proxy for a VM thread's page could not start.";
  }
}

// Bounded so a guest that floods denials cannot grow host memory; the oldest events go first.
const BLOCKED_EVENT_BUFFER = 1024;

/**
 * Each guest connection holds a host socket, and a tunnel or route a second one upstream, for as
 * long as the guest keeps it open. Far above what a package manager opens at once.
 */
const MAX_CONNECTIONS_PER_VM = 512;
/**
 * How long a connection that sends nothing keeps an idle VM running. HTTP clients open spare ones,
 * which they can keep for as long as they run.
 */
const SILENT_CONNECTION_HOLDS = "5 seconds";
/**
 * How long an idle connection stays open. Longer than clients keep theirs (Codex: 90 seconds), since
 * one that is closed here as its next request arrives fails that request.
 */
const IDLE_CONNECTION_MS = 120_000;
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

export const TUNNEL_PORT = 443;

// An exact name scores above every wildcard; among wildcards, the longest suffix wins.
const specificity = (entry: string) =>
  entry.startsWith("*.") ? entry.length : Number.MAX_SAFE_INTEGER;

const credentialFor = (credentials: ReadonlyArray<VmHostCredential>, hostname: string) =>
  credentials
    .filter((credential) => vmHostMatches(credential.host, hostname))
    .reduce<VmHostCredential | undefined>(
      (best, credential) =>
        best === undefined || specificity(credential.host) > specificity(best.host)
          ? credential
          : best,
      undefined,
    );

const sharedCredentials = (credentials: ReadonlyArray<VmHostCredential>) =>
  credentials.filter(({ vmOnly }) => vmOnly !== true);

/**
 * All a project's setup can reach under `policy`, credentials' values included, and the hosts it
 * goes without one at, since a wildcard's would be sent there otherwise.
 */
const setupAccessOf = ({ allowlist, downloadHosts, credentials }: VmNetworkPolicy) =>
  JSON.stringify([
    [...new Set(allowlist)].sort(),
    sharedCredentials(credentials)
      .map(({ host, header }) => [
        host,
        ...(header === undefined ? [] : [header.name, header.value]),
      ])
      .sort(([left], [right]) => (left! < right! ? -1 : 1)),
    downloadHosts
      .map((download) => [download.host, download.registry ?? "", allowsNpmAudit(download)])
      .sort(([left], [right]) => (left! < right! ? -1 : 1)),
  ]);

const sameHeader = (left: VmHostCredential["header"], right: VmHostCredential["header"]) =>
  left?.name === right?.name && left?.value === right?.value;

/** `host:port` from a CONNECT request line, IPv6 hosts in brackets. */
const connectTarget = (authority: string) => {
  const match = /^(\[[^\]]*\]|[^:]*):(\d{1,5})$/u.exec(authority);
  return match === null ? undefined : { hostname: match[1]!, port: Number(match[2]) };
};

export const systemLookup = (hostname: string) =>
  Effect.promise((): Promise<ReadonlyArray<VmResolvedAddress>> =>
    NodeDnsPromises.lookup(hostname, { all: true, verbatim: true }).catch(() => []),
  );

// Only the checked addresses, all of them, so a broken IPv6 route does not block IPv4.
export const systemDial = (input: {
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

/**
 * The checks every `CONNECT` passes before anything is dialed. The name is resolved once and only
 * the returned addresses may be dialed, so a rebinding answer can't slip in.
 */
export const checkConnect = Effect.fn("VmProxy.checkConnect")(function* <
  Policy extends VmReachableHosts,
>(input: {
  readonly authority: string;
  readonly policy: Effect.Effect<Policy>;
  readonly lookup: NonNullable<VmProxyOptions["lookup"]>;
}) {
  const target = connectTarget(input.authority);
  const hostname = target === undefined ? "(invalid host)" : normalizeHostname(target.hostname);
  if (
    target === undefined ||
    target.port !== TUNNEL_PORT ||
    NodeNet.isIP(hostname) !== 0 ||
    isVmInternalHostName(hostname)
  ) {
    return { result: "forbidden", hostname, policy: undefined } as const;
  }
  const policy = yield* input.policy;
  const reach = vmHostReach(policy, hostname);
  if (reach === "blocked") return { result: "forbidden", hostname, policy } as const;
  const addresses = yield* input.lookup(hostname);
  if (addresses.length === 0) return { result: "unresolved", hostname } as const;
  if (addresses.some(({ address, family }) => isLocalAddress(address, family))) {
    return { result: "forbidden", hostname, policy: undefined } as const;
  }
  return { result: "allowed", hostname, addresses, policy, reach } as const;
});

/** `checkConnect` for a page of a VM's, which may reach less than the VM. */
export const checkPageConnect = Effect.fn("VmProxy.checkPageConnect")(function* (input: {
  readonly authority: string;
  readonly hosts: Effect.Effect<VmReachableHosts>;
  readonly lookup: NonNullable<VmProxyOptions["lookup"]>;
}) {
  const checked = yield* checkConnect({
    authority: input.authority,
    lookup: input.lookup,
    policy: Effect.map(input.hosts, (hosts) => ({
      allowlist: vmPageHosts(hosts),
      downloadHosts: [],
      reachable: hosts,
    })),
  });
  if (checked.result !== "forbidden") return checked;
  const downloadOnly =
    checked.policy !== undefined &&
    vmPageBlockedHosts(checked.policy.reachable, [checked.hostname]).length > 0;
  return { result: "forbidden", hostname: checked.hostname, downloadOnly } as const;
});

/** Joins a client's `CONNECT` to `upstream`, a dial to the addresses `checkConnect` returned. */
const joinTunnel = (input: {
  readonly hostname: string;
  readonly upstream: NodeNet.Socket;
  readonly socket: NodeStream.Duplex;
  readonly head: Buffer;
}) => {
  const { upstream, socket } = input;
  let established = false;
  upstream.once("connect", () => {
    established = true;
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (input.head.length > 0) upstream.write(input.head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => {
    if (established) return void socket.destroy();
    socket.end(rawResponse("502 Bad Gateway", `T3 Code could not connect to ${input.hostname}.\n`));
  });
  upstream.once("close", () => {
    if (established) socket.destroy();
  });
  socket.once("close", () => upstream.destroy());
  socket.on("error", () => upstream.destroy());
};

const forbiddenBody = (refused: string) => `Blocked by T3 Code's VM network policy: ${refused}.\n`;
const unresolvedBody = (hostname: string) => `T3 Code could not resolve ${hostname}.\n`;
const unreachable = (hostname: string) => `${hostname} is not reachable from this VM thread`;

const NOT_A_MEMBER = forbiddenBody("this VM has no such thread");

/** What `vmGuestProxyEnv` made a guest's clients send. The guest can write anything here. */
const claimedThread = (request: NodeHttp.IncomingMessage): string | undefined => {
  const header = request.headers["proxy-authorization"];
  if (header === undefined) return undefined;
  const encoded = /^Basic +(\S+)$/iu.exec(header)?.[1] ?? "";
  const text = Buffer.from(encoded, "base64").toString("utf8");
  return text.slice(0, Math.max(0, text.lastIndexOf(":")));
};

const rawResponse = (status: string, text: string) =>
  `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;

export interface RouteRequest {
  readonly vmId: VmId;
  /** Which of the VM's threads it counts as. The guest can name another, never one outside the VM. */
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

const providerCredentialHeader = (credential: VmClaudeCredential) =>
  credential.type === "apiKey"
    ? { name: "x-api-key", value: credential.apiKey }
    : { name: "authorization", value: `Bearer ${credential.accessToken}` };

const providerRequestHeaders = (
  request: NodeHttp.IncomingMessage,
  body: Buffer,
  credential: VmClaudeCredential,
): NodeHttp.OutgoingHttpHeaders => {
  const headers = withoutHopByHop(request.headers, GUEST_REQUEST_HEADERS);
  headers["content-length"] = body.length;
  const { name, value } = providerCredentialHeader(credential);
  headers[name] = value;
  if (credential.type === "apiKey") return headers;
  const betas = [request.headers["anthropic-beta"] ?? []].flat().join(",");
  if (!betas.split(",").some((beta) => beta.trim() === OAUTH_BETA)) {
    headers["anthropic-beta"] = betas ? `${betas},${OAUTH_BETA}` : OAUTH_BETA;
  }
  return headers;
};

const sameCredential = (left: VmClaudeCredential, right: VmClaudeCredential) =>
  left.type === "oauth"
    ? right.type === "oauth" && left.accessToken === right.accessToken
    : right.type === "apiKey" && left.apiKey === right.apiKey;

const DOWNLOAD_ONLY_STATUS = "Download-only host in T3 Code";
// Requests to a private registry have a path before it. No escape, parameter, dot segment or empty
// segment, since a server could read those as the address of something else.
const NPM_AUDIT_PATH =
  /^(?:\/(?!\.{1,2}\/)[\w.~@+-]+)*\/-\/npm\/v1\/security\/(?:advisories\/bulk|audits(?:\/quick)?)$/u;
// Some of the tools send a project's whole lock file.
const MAX_AUDIT_REQUEST_BYTES = 8 * 1024 * 1024;
// All that npm, pnpm and yarn need: what else they send names the command or their own session.
const NPM_AUDIT_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "authorization",
  "content-encoding",
  "content-type",
  "user-agent",
]);
const isNpmAudit = (method: string, path: string) => method === "POST" && NPM_AUDIT_PATH.test(path);
const GIT_REFS = /\/info\/refs\?(?:[^#]*&)?service=git-/u;
// Frameworks take the method from these; some read `_` as `-`.
const METHOD_OVERRIDE = /^x[-_](?:http[-_])?method(?:[-_]override)?$/u;

interface DownloadRefusal {
  readonly refused: string;
  readonly git?: true;
  /** The user turned off what was asked, which tools do by themselves. */
  readonly expected?: true;
}

/** Why a request to a download-only host is refused, or undefined for a download. */
const downloadRefusal = (
  access: VmDownloadAccess,
  hostname: string,
  request: Pick<NodeHttp.IncomingMessage, "headers"> & {
    readonly method: string;
    readonly path: string;
  },
): DownloadRefusal | undefined => {
  const { method, path, headers } = request;
  const downloadOnly = `${hostname} is download only in this VM thread`;
  if (method === "GET" || method === "HEAD") {
    if (
      headers["transfer-encoding"] !== undefined ||
      Number(headers["content-length"] ?? 0) !== 0
    ) {
      return { refused: `${downloadOnly}, so a ${method} request with a body is refused` };
    }
    // Git shows this answer's text, but only the status of the `POST` that would follow.
    return GIT_REFS.test(path)
      ? {
          refused: `${downloadOnly}, and Git needs more than downloads to fetch or push there`,
          git: true,
        }
      : undefined;
  }
  if (isNpmAudit(method, path)) {
    if (allowsNpmAudit(access)) return undefined;
    if (access.audit === false) {
      return { refused: `the user turned audit requests off for ${hostname}`, expected: true };
    }
  }
  return { refused: `${downloadOnly}, so ${method} requests are refused` };
};

const TRACE_WITH_CREDENTIAL =
  "T3 Code sends no TRACE request to a host it adds a credential for: the answer would show it.\n";

const CA_ROUTE_HOST = "ca.t3.internal";
const CA_PATH = "/ca.pem";
/** Where a guest gets the CA it must trust for intercepted hosts; the guest image installs it at boot. */
export const VM_PROXY_CA_URL = `http://${CA_ROUTE_HOST}${CA_PATH}`;

// Leaves are renewed this long before they expire.
const LEAF_RENEW_MS = 7 * 24 * 60 * 60 * 1000;
// Bounds the leaf cache a guest spraying names could grow.
const MAX_LEAVES = 1024;

/** An https agent whose connections go to the addresses a CONNECT checked, and nowhere else. */
class CheckedAgent extends NodeHttps.Agent {
  readonly #dial: () => NodeStream.Duplex;
  readonly #secure: (socket: NodeStream.Duplex) => NodeTls.TLSSocket;
  readonly #dialing = new Set<NodeStream.Duplex>();
  constructor(
    dial: () => NodeStream.Duplex,
    secure: (socket: NodeStream.Duplex) => NodeTls.TLSSocket,
  ) {
    super({ keepAlive: true });
    this.#dial = dial;
    this.#secure = secure;
  }
  // TLS starts only once connected. A socket that goes on to a host's next address replaces its
  // handle, and Node crashes if TLS already wraps the first one.
  override createConnection(
    _options: unknown,
    created?: (error: Error | null, socket: NodeStream.Duplex) => void,
  ): undefined {
    const socket = this.#dial();
    this.#dialing.add(socket);
    const failed = (error: Error) => created?.(error, socket);
    socket.once("error", failed);
    socket.once("close", () => this.#dialing.delete(socket));
    socket.once("connect", () => {
      this.#dialing.delete(socket);
      socket.off("error", failed);
      created?.(null, this.#secure(socket));
    });
  }
  override destroy() {
    for (const socket of this.#dialing) socket.destroy(new Error("The tunnel closed."));
    super.destroy();
  }
}

/** An established `CONNECT` or one still dialing, which `recheck` closes. */
interface OpenConnection {
  readonly hostname: string;
  /** Every credential its requests went out with: an earlier one may still be answered. */
  readonly sent: Array<VmHostCredential["header"]>;
  /** It took any request, so one that uploads may be under way. */
  anyRequest: boolean;
  readonly close: () => void;
}

interface InterceptedTunnel extends OpenConnection {
  readonly threadId: ThreadId;
  readonly setupOf: VmId | undefined;
  readonly agent: CheckedAgent;
}

const MCP_ROUTE_HOST = "mcp.t3.internal";
// The MCP endpoint only: the server's `/oauth*`, `/.well-known/*` and upload routes stay unreachable.
const MCP_PATH = "/mcp";
/** Where a guest reaches its thread's T3 MCP session. */
export const VM_MCP_URL = `http://${MCP_ROUTE_HOST}${MCP_PATH}`;
// T3's MCP server names (`McpServerName`): nothing a path could smuggle a segment or host through.
const USER_MCP_PATH = /^\/servers\/([a-z][a-z0-9_-]{0,47})$/u;
const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** Where a guest reaches the user's MCP server `name`, which runs on the host. */
export const vmUserMcpUrl = (name: string) => `http://${MCP_ROUTE_HOST}/servers/${name}`;
const WORK_PATH = "/work";
/** Where a login VM's agent reaches the tools that work in its thread's VM. */
export const VM_WORK_MCP_URL = `http://${MCP_ROUTE_HOST}${WORK_PATH}`;
const MCP_METHODS = new Set(["GET", "POST", "DELETE"]);
// Requests to the tools a VM thread has are small; responses stream.
const MAX_MCP_REQUEST_BYTES = 4 * 1024 * 1024;

/** T3's own headers an agent may send (mcpSession.ts): each only shortens the list of tools. */
const GUEST_T3_HEADERS: ReadonlySet<string> = new Set(["t3-direct-tools", "t3-tool-exposure"]);
/**
 * Besides hop-by-hop headers and the guest's own auth and cookies: `Origin` (which `/mcp`
 * refuses) and the headers that change how T3 reads a request (other `t3-*`, forwarding).
 */
const mcpRequestHeaders = (headers: NodeHttp.IncomingHttpHeaders) => {
  const kept = withoutHopByHop(headers, [...GUEST_REQUEST_HEADERS, "origin", "forwarded"]);
  for (const name of Object.keys(kept)) {
    if (
      (name.startsWith("t3-") && !GUEST_T3_HEADERS.has(name)) ||
      name.startsWith("x-forwarded-")
    ) {
      delete kept[name];
    }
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
  const connections = new WeakMap<object, Pick<VmProxyConnection, "vmId" | "holdsVm" | "setup">>();

  const ca = options.ca ?? makeCa(yield* Clock.currentTimeMillis);

  // Setup images' names and logs show a hash of this. The key, which the T3 home's servers share
  // and no guest or log ever sees, keeps weak credentials from being guessed from it.
  const accessKey = NodeCrypto.createHmac(
    "sha256",
    ca.privateKey.export({ type: "pkcs8", format: "der" }),
  )
    .update("vm-setup-access")
    .digest();
  const setupAccessKey = (policy: VmNetworkPolicy) =>
    NodeCrypto.createHmac("sha256", accessKey).update(setupAccessOf(policy)).digest("hex");

  // Per VM, each access its setup made requests under, and when it last did.
  const setupAccess = new Map<VmId, Map<string, number>>();
  let setupRequests = 0;
  const policyFor = (threadId: ThreadId, setupOf: VmId | undefined) =>
    setupOf !== undefined
      ? Effect.map(options.policy(threadId), (policy) => {
          const used = setupAccess.get(setupOf) ?? new Map<string, number>();
          setupAccess.set(setupOf, used.set(setupAccessKey(policy), ++setupRequests));
          return { ...policy, credentials: sharedCredentials(policy.credentials) };
        })
      : options.policy(threadId);

  const report = (request: VmBlockedRequest) => PubSub.publish(blockedEvents, request);

  const deny = Effect.fn("VmProxy.deny")(function* (input: {
    readonly threadId: ThreadId;
    readonly hostname: string;
    readonly method: string;
    readonly response: NodeHttp.ServerResponse;
    readonly refused?: string | undefined;
    /** Why, at a host the thread may download from. */
    readonly download?: Omit<DownloadRefusal, "refused">;
  }) {
    const { threadId, hostname, method, download } = input;
    if (download === undefined) yield* report({ threadId, hostname, method });
    else {
      // npm and others show the status text and not the body.
      input.response.statusMessage = DOWNLOAD_ONLY_STATUS;
      if (!download.expected) {
        const git = download.git === undefined ? {} : { git: download.git };
        yield* report({ threadId, hostname, method, reason: "download-only", ...git });
      }
    }
    const text = forbiddenBody(input.refused ?? unreachable(input.hostname));
    input.response.writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    input.response.end(text);
  });

  const provider = yield* makeProviderUpstream(options.providerOrigin ?? ANTHROPIC_API_ORIGIN);
  const sendToProvider = (input: {
    readonly request: NodeHttp.IncomingMessage;
    readonly target: URL;
    readonly body: Buffer;
    readonly credential: VmClaudeCredential;
  }) =>
    provider.send({
      method: "POST",
      path: `${input.target.pathname}${input.target.search}`,
      headers: providerRequestHeaders(input.request, input.body, input.credential),
      body: input.body,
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
      if (typeof __F10_SERVER_BUNDLE__ === "undefined" && options.replay !== undefined) {
        const replay = yield* options.replay(threadId);
        if (replay === "unknown") {
          return yield* answerJson(
            response,
            503,
            "api_error",
            "This VM's thread could not be read.",
          );
        }
        if (replay !== undefined) {
          return yield* replay({ path: target.pathname, body, response }).pipe(
            // The guest picks the body, and one nested deep enough overflows the player's stack.
            Effect.catchCause(() =>
              answerJson(response, 500, "api_error", "The replay could not answer this request."),
            ),
          );
        }
      }
      const policy = yield* options.policy(threadId);
      const credentialNow = (refresh: boolean) =>
        Effect.map(policy.providerCredential({ refresh }), (credential) =>
          credential?.type === "oauth" || credential?.type === "apiKey" ? credential : undefined,
        );
      const credential = yield* credentialNow(false);
      if (credential === undefined) {
        return yield* answerJson(response, 401, "authentication_error", SIGNED_OUT_MESSAGE);
      }
      let sent = credential;
      let answer = yield* sendToProvider({ request, target, body, credential });
      // A 401 means the request was not processed, so it is safe to send again once.
      if (answer.statusCode === 401) {
        const renewed = yield* credentialNow(true);
        if (renewed !== undefined && !sameCredential(renewed, credential)) {
          answer.resume();
          sent = renewed;
          answer = yield* sendToProvider({ request, target, body, credential: renewed });
        }
      }
      const { statusMessage, headers } = withoutReflectedCredential(
        { statusMessage: answer.statusMessage, headers: withoutHopByHop(answer.headers) },
        providerCredentialHeader(sent),
        {
          path: `${target.pathname}${target.search}`,
          headers: withoutHopByHop(request.headers, GUEST_REQUEST_HEADERS),
          body: body.subarray(0, MAX_COMPARED_BODY_BYTES),
        },
      );
      response.writeHead(answer.statusCode ?? 502, statusMessage, headers);
      pipeUpstream(answer, response);
    },
    (effect, { response }) =>
      effect.pipe(
        Effect.catch(() =>
          answerJson(response, 502, "api_error", "T3 Code could not reach the provider API."),
        ),
      ),
  );

  const answerMcp = Effect.fnUntraced(function* (
    { request, response }: Pick<RouteRequest, "request" | "response">,
    handler: VmUserMcpHandler,
    body: Buffer,
  ) {
    const parsed =
      request.method === "POST"
        ? decodeJsonBody(body.toString("utf8"))
        : Option.some<unknown>(undefined);
    if (Option.isNone(parsed)) {
      return yield* answerText(response, 400, "The request is not JSON.\n");
    }
    yield* handler({ request, response, body: parsed.value });
  });

  // A user MCP server the thread may use now, by the name in the path; the host runs it.
  const userMcpRoute = Effect.fn("VmProxy.userMcpRoute")(
    function* (input: RouteRequest, name: string, body: Buffer) {
      const { threadId, deny } = input;
      const handler = yield* (yield* options.policy(threadId)).userMcp?.(name) ?? Effect.undefined;
      if (handler === undefined) {
        return yield* deny(`the MCP server ${name} is not available in this VM thread`);
      }
      yield* answerMcp(input, handler, body);
    },
    (effect, { response }) =>
      effect.pipe(
        Effect.catchCause(() =>
          answerText(response, 502, "T3 Code could not run the MCP server.\n"),
        ),
      ),
  );

  // The thread's own T3 MCP session, with the token T3 holds for it; the guest sends none.
  const mcpRoute: Route = Effect.fn("VmProxy.mcpRoute")(
    function* (input: RouteRequest) {
      const { threadId, request, response, target, deny } = input;
      const user = USER_MCP_PATH.exec(target.pathname);
      if (
        (target.pathname !== MCP_PATH && user === null) ||
        !MCP_METHODS.has(request.method ?? "")
      ) {
        return yield* deny(
          `${target.hostname} only answers T3 Code's MCP endpoint and MCP servers opted into VM threads`,
        );
      }
      const body = yield* readBody(request, MAX_MCP_REQUEST_BYTES);
      if (body === undefined) {
        return yield* answerText(response, 413, "The request is too large.\n");
      }
      if (user !== null) return yield* userMcpRoute(input, user[1]!, body);
      const mcp = yield* (yield* options.policy(threadId)).mcp();
      if (mcp === undefined || options.serveMcp === undefined) {
        return yield* answerText(response, 503, "This thread has no T3 Code MCP session.\n");
      }
      yield* options.serveMcp({
        request,
        response,
        headers: {
          ...mcpRequestHeaders(request.headers),
          authorization: mcp.authorization,
        },
        body,
      });
    },
    (effect, { response }) =>
      effect.pipe(
        Effect.catchCause(() =>
          answerText(response, 502, "T3 Code could not reach its MCP server.\n"),
        ),
      ),
  );

  const loginNetwork = (vmId: VmId) => {
    const instanceId = loginVmInstance(vmId);
    return instanceId === undefined ? undefined : (options.login?.(instanceId) ?? NO_LOGIN_NETWORK);
  };

  // Of a login VM, only MCP, and only with the token of one of its processes. Nothing it is refused
  // is a thread's to know.
  const onLoginRequest = Effect.fn("VmProxy.onLoginRequest")(function* (
    login: VmLoginNetwork,
    input: Omit<RouteRequest, "threadId" | "deny" | "target"> & {
      readonly hostname: string;
      readonly target: URL | undefined;
    },
  ) {
    const { request, response, target, hostname } = input;
    const deny = (refused = `${hostname} is not reachable from this VM`) =>
      answerText(response, 403, forbiddenBody(refused));
    if (target === undefined || hostname !== MCP_ROUTE_HOST) return yield* deny();
    const { authorization } = request.headers;
    const process = login.process(authorization);
    const noProcess = "no running agent has this token";
    if (process === undefined) return yield* deny(noProcess);
    delete request.headers.authorization;
    if (target.pathname !== WORK_PATH) {
      return yield* mcpRoute({ ...input, target, threadId: process.threadId, deny });
    }
    if (!MCP_METHODS.has(request.method ?? "")) return yield* deny();
    const body = yield* readBody(request, MAX_MCP_REQUEST_BYTES);
    if (body === undefined) return yield* answerText(response, 413, "The request is too large.\n");
    // The guest decides how long its body takes, and the process can have ended by then.
    if (login.process(authorization) === undefined) return yield* deny(noProcess);
    yield* answerMcp(input, process.work, body).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A thread's tools failed for its agent in a login VM", cause).pipe(
          Effect.andThen(answerText(response, 502, "T3 Code could not run this thread's tools.\n")),
        ),
      ),
    );
  });

  // Public, so every guest may fetch it.
  const caRoute = Effect.fn("VmProxy.caRoute")(function* ({
    request,
    response,
    target,
    deny,
  }: Pick<RouteRequest, "request" | "response" | "target" | "deny">) {
    if (request.method !== "GET" || target.pathname !== CA_PATH) {
      return yield* deny(`${target.hostname} only serves ${CA_PATH}`);
    }
    response.writeHead(200, {
      "content-type": "application/x-pem-file",
      "content-length": Buffer.byteLength(ca.certificate),
    });
    response.end(ca.certificate);
  });

  const hostEnv = options.hostEnv ?? (yield* HostProcess.Environment);
  const gitRoute = yield* makeGitRoute({ policy: options.policy, hostEnv });
  const codexRoute = yield* makeCodexRoute({
    policy: options.policy,
    ...(options.codexOrigin === undefined ? {} : { origin: options.codexOrigin }),
  });
  const routes = new Map<string, Route>([
    [PROVIDER_ROUTE_HOST, providerRoute],
    [VM_CODEX_ROUTE_HOST, codexRoute.route],
    [GIT_ROUTE_HOST, gitRoute.route],
    [MCP_ROUTE_HOST, mcpRoute],
  ]);

  const leafKey = generateLeafKey();
  const leafKeyPem = leafKey.privateKey.export({ type: "pkcs8", format: "pem" });
  const leaves = new Map<string, { readonly context: NodeTls.SecureContext; renewAt: number }>();
  const leafContext = (hostname: string, now: number) => {
    const cached = leaves.get(hostname);
    if (cached !== undefined && cached.renewAt > now) return cached.context;
    const leaf = issueLeaf(ca, hostname, leafKey.publicKey, now);
    const context = NodeTls.createSecureContext({ key: leafKeyPem, cert: leaf.certificate });
    leaves.delete(hostname);
    if (leaves.size >= MAX_LEAVES) leaves.delete(leaves.keys().next().value!);
    leaves.set(hostname, { context, renewAt: leaf.notAfter - LEAF_RENEW_MS });
    return context;
  };

  const openConnections = new Map<ThreadId, Set<OpenConnection>>();
  // A policy read before one of these may be the old one.
  let rechecks = 0;
  const trackConnection = (
    threadId: ThreadId,
    connection: OpenConnection,
    socket: NodeStream.Duplex,
  ) => {
    const open = openConnections.get(threadId) ?? new Set<OpenConnection>();
    openConnections.set(threadId, open.add(connection));
    socket.once("close", () => {
      open.delete(connection);
      if (open.size === 0 && openConnections.get(threadId) === open) {
        openConnections.delete(threadId);
      }
    });
  };
  const recheckThread = Effect.fn("VmProxy.recheckThread")(function* (threadId: ThreadId) {
    const policy = yield* options.policy(threadId).pipe(
      // Unreadable, it allows nothing.
      Effect.catchCause(() => Effect.undefined),
    );
    for (const connection of openConnections.get(threadId) ?? []) {
      const { hostname, sent } = connection;
      const credential = credentialFor(policy?.credentials ?? [], hostname)?.header;
      const reach = policy === undefined ? "blocked" : vmHostReach(policy, hostname);
      if (
        reach === "blocked" ||
        (reach !== "all" && connection.anyRequest) ||
        sent.some((header) => !sameHeader(header, credential))
      ) {
        connection.close();
      }
    }
  });
  const recheck = Effect.suspend(() => {
    rechecks += 1;
    return Effect.forEach([...openConnections.keys()], recheckThread, {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const tunnels = new WeakMap<object, InterceptedTunnel>();

  // A request inside an intercepted tunnel, re-sent to the host the CONNECT checked with its
  // credential. The policy is read again, so a removed host or credential applies at once.
  const onIntercepted = Effect.fn("VmProxy.onIntercepted")(
    function* (
      tunnel: InterceptedTunnel,
      request: NodeHttp.IncomingMessage,
      response: NodeHttp.ServerResponse,
    ) {
      const { threadId, hostname, setupOf } = tunnel;
      const method = request.method ?? "";
      const path = request.url ?? "";
      // The credential is for the CONNECT's host; a request naming another (a shared CDN or
      // virtual host) must not carry it there.
      const host = request.headers.host ?? "";
      const named = URL.canParse(`https://${host}`) ? new URL(`https://${host}`) : undefined;
      const currentPolicy = Effect.gen(function* () {
        let readAt = rechecks;
        let current = yield* policyFor(threadId, setupOf);
        while (readAt !== rechecks) {
          readAt = rechecks;
          current = yield* policyFor(threadId, setupOf);
        }
        return { ...current, reach: vmHostReach(current, hostname) };
      });
      let policy = yield* currentPolicy;
      let body: Buffer | undefined;
      if (
        typeof policy.reach === "object" &&
        allowsNpmAudit(policy.reach) &&
        isNpmAudit(method, path)
      ) {
        body = yield* readBody(request, MAX_AUDIT_REQUEST_BYTES);
        if (body === undefined) {
          return yield* answerText(response, 413, "The audit request is too large.\n");
        }
        // The guest decides how long its body takes.
        policy = yield* currentPolicy;
      }
      const { reach } = policy;
      if (
        !path.startsWith("/") ||
        named === undefined ||
        normalizeHostname(named.hostname) !== hostname ||
        (named.port !== "" && named.port !== String(TUNNEL_PORT)) ||
        reach === "blocked"
      ) {
        return yield* deny({ threadId, hostname, method, response });
      }
      const downloadOnly = reach !== "all";
      if (downloadOnly) {
        const refusal = downloadRefusal(reach, hostname, {
          method,
          path,
          headers: request.headers,
        });
        if (refusal !== undefined) {
          const { refused, ...download } = refusal;
          return yield* deny({ threadId, hostname, method, response, refused, download });
        }
      } else tunnel.anyRequest = true;
      const credential = credentialFor(policy.credentials, hostname)?.header;
      // TRACE asks a host to send the request back, credential included.
      if (credential !== undefined && method === "TRACE") {
        return yield* answerText(response, 405, TRACE_WITH_CREDENTIAL);
      }
      const headers = withoutHopByHop(request.headers, [
        "host",
        ...(credential === undefined
          ? []
          : [credential.name.toLowerCase(), "expect", "max-forwards"]),
        ...(downloadOnly
          ? [
              "content-length",
              "expect",
              ...Object.keys(request.headers).filter((name) =>
                body === undefined ? METHOD_OVERRIDE.test(name) : !NPM_AUDIT_HEADERS.has(name),
              ),
            ]
          : []),
      ]);
      if (body !== undefined) headers["content-length"] = body.length;
      // Otherwise Node sends the body of a GET without its length, and the host reads a new request.
      const chunked = body === undefined && request.headers["transfer-encoding"] !== undefined;
      if (chunked) headers["transfer-encoding"] = "chunked";
      // A host that answers before it read a body can take the rest for the start of the next
      // request, and that one's credential, added by then, for something to store. So none follows.
      if (chunked || Number(request.headers["content-length"] ?? 0) > 0) {
        headers.connection = "close";
      }
      const guestHeaders = { ...headers };
      const bodyStart: Array<Buffer> = [];
      if (credential !== undefined) {
        headers[credential.name] = credential.value;
        if (!tunnel.sent.some((header) => sameHeader(header, credential))) {
          tunnel.sent.push(credential);
        }
      }
      const answer = yield* Effect.callback<NodeHttp.IncomingMessage, VmProxyUpstreamError>(
        (resume) => {
          const upstream = NodeHttps.request(
            { host: hostname, port: TUNNEL_PORT, method, path, headers, agent: tunnel.agent },
            (answer) => resume(Effect.succeed(answer)),
          );
          upstream.on("error", (cause) =>
            resume(Effect.fail(new VmProxyUpstreamError({ upstream: "tunnel", cause }))),
          );
          request.on("error", () => upstream.destroy());
          if (body !== undefined) {
            bodyStart.push(body.subarray(0, MAX_COMPARED_BODY_BYTES));
            upstream.end(body);
            return Effect.sync(() => upstream.destroy());
          }
          let left = credential === undefined ? 0 : MAX_COMPARED_BODY_BYTES;
          request.on("data", (chunk: Buffer) => {
            if (left > 0) bodyStart.push(chunk.subarray(0, left));
            left -= chunk.length;
          });
          request.pipe(upstream);
          return Effect.sync(() => upstream.destroy());
        },
      );
      const { statusMessage, headers: answerHeaders } = withoutReflectedCredential(
        { statusMessage: answer.statusMessage, headers: withoutHopByHop(answer.headers) },
        credential,
        { path, headers: guestHeaders, body: Buffer.concat(bodyStart) },
      );
      response.writeHead(answer.statusCode ?? 502, statusMessage, answerHeaders);
      pipeUpstream(answer, response);
    },
    (effect, tunnel, _request, response) =>
      effect.pipe(
        Effect.catch(() =>
          answerText(response, 502, `T3 Code could not reach ${tunnel.hostname}.\n`),
        ),
      ),
  );

  const interceptServer = NodeHttp.createServer();
  interceptServer.on("request", (request, response) => {
    const tunnel = tunnels.get(request.socket);
    if (tunnel === undefined) return void response.destroy();
    run(onIntercepted(tunnel, request, response));
  });

  const intercept = Effect.fn("VmProxy.intercept")(function* (input: {
    readonly threadId: ThreadId;
    readonly setupOf: VmId | undefined;
    readonly hostname: string;
    readonly addresses: ReadonlyArray<VmResolvedAddress>;
    readonly socket: NodeStream.Duplex;
    readonly head: Buffer;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const { hostname, socket } = input;
    const agent = new CheckedAgent(
      () => dial({ hostname, port: TUNNEL_PORT, addresses: input.addresses }),
      (upstream) =>
        NodeTls.connect({
          socket: upstream,
          host: hostname,
          servername: hostname,
          ALPNProtocols: ["http/1.1"],
          ...(options.upstreamCa === undefined ? {} : { ca: options.upstreamCa }),
        }),
    );
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (input.head.length > 0) socket.unshift(input.head);
    // HTTP/1.1 only: the proxy re-sends requests one by one.
    const tls = new NodeTls.TLSSocket(socket, {
      isServer: true,
      secureContext: leafContext(hostname, now),
      ALPNProtocols: ["http/1.1"],
    });
    const tunnel: InterceptedTunnel = {
      threadId: input.threadId,
      setupOf: input.setupOf,
      hostname,
      agent,
      sent: [],
      anyRequest: false,
      close: () => tls.destroy(),
    };
    tunnels.set(tls, tunnel);
    trackConnection(input.threadId, tunnel, socket);
    tls.on("error", () => tls.destroy());
    tls.once("close", () => {
      agent.destroy();
      socket.destroy();
    });
    interceptServer.emit("connection", tls);
  });

  // A setup is the VM's, never one of its threads'.
  const requestThread = (vmId: VmId, setup: boolean, request: NodeHttp.IncomingMessage) =>
    options.thread(vmId, setup ? undefined : claimedThread(request));

  const onRequest = Effect.fn("VmProxy.onRequest")(function* (
    vmId: VmId,
    setup: boolean,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) {
    const target = requestTarget(request);
    const hostname = target === undefined ? "(invalid host)" : normalizeHostname(target.hostname);
    if (target !== undefined && hostname === CA_ROUTE_HOST) {
      return yield* caRoute({
        request,
        response,
        target,
        deny: (refused) => answerText(response, 403, forbiddenBody(refused ?? hostname)),
      });
    }
    const login = loginNetwork(vmId);
    if (login !== undefined) {
      return yield* onLoginRequest(login, { vmId, request, response, target, hostname });
    }
    const threadId = yield* requestThread(vmId, setup, request);
    if (threadId === undefined) return yield* answerText(response, 403, NOT_A_MEMBER);
    const method = request.method ?? "";
    const denyRequest = (refused?: string) =>
      deny({ threadId, hostname, method, response, refused });
    // Threads share what a setup makes, so it gets nothing of this one's: not its provider, branch
    // or T3 session.
    const route = setup ? undefined : routes.get(hostname);
    if (target === undefined || route === undefined) return yield* denyRequest();
    yield* route({ vmId, threadId, request, response, target, deny: denyRequest });
  });

  const onConnect = Effect.fn("VmProxy.onConnect")(function* (
    vmId: VmId,
    setup: boolean,
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) {
    const login = loginNetwork(vmId);
    if (login !== undefined) {
      const checked = yield* checkConnect({
        authority: request.url ?? "",
        policy: Effect.succeed({ allowlist: login.hosts, downloadHosts: [] }),
        lookup,
      });
      const { hostname } = checked;
      if (checked.result !== "allowed") {
        return void socket.end(rawResponse("403 Forbidden", forbiddenBody(unreachable(hostname))));
      }
      if (socket.destroyed) return;
      const upstream = dial({ hostname, port: TUNNEL_PORT, addresses: checked.addresses });
      return joinTunnel({ hostname, upstream, socket, head });
    }
    const setupOf = setup ? vmId : undefined;
    const threadId = yield* requestThread(vmId, setup, request);
    if (threadId === undefined) return void socket.end(rawResponse("403 Forbidden", NOT_A_MEMBER));
    if (!setup && request.url === CODEX_WEBSOCKET_AUTHORITY) {
      return codexRoute.refuseWebSocket(socket, head);
    }
    const readAt = rechecks;
    const checked = yield* checkConnect({
      authority: request.url ?? "",
      policy: policyFor(threadId, setupOf),
      lookup,
    });
    const { hostname } = checked;
    if (checked.result === "forbidden") {
      yield* report({ threadId, hostname, method: "CONNECT" });
      return void socket.end(rawResponse("403 Forbidden", forbiddenBody(unreachable(hostname))));
    }
    if (checked.result === "unresolved") {
      return void socket.end(rawResponse("502 Bad Gateway", unresolvedBody(hostname)));
    }
    if (socket.destroyed) return;
    const { addresses, policy, reach } = checked;
    if (reach !== "all" || credentialFor(policy.credentials, hostname)?.header !== undefined) {
      yield* intercept({ threadId, setupOf, hostname, addresses, socket, head });
    } else {
      const upstream = dial({ hostname, port: TUNNEL_PORT, addresses });
      joinTunnel({ hostname, upstream, socket, head });
      trackConnection(
        threadId,
        { hostname, sent: [], anyRequest: true, close: () => socket.destroy() },
        socket,
      );
    }
    // A recheck meanwhile didn't see this connection.
    if (readAt !== rechecks) yield* recheckThread(threadId);
  });

  const server = NodeHttp.createServer();
  server.on("request", (request, response) => {
    const connection = connections.get(request.socket);
    if (connection === undefined) return void response.destroy();
    // Only the VM's Claude talks MCP, and its lease covers that; its open subscription stream
    // must not keep a VM it sleeps in running.
    const target = requestTarget(request);
    connection.holdsVm(
      target === undefined || normalizeHostname(target.hostname) !== MCP_ROUTE_HOST,
    );
    response.once("close", () => connection.holdsVm(false));
    run(onRequest(connection.vmId, connection.setup === true, request, response));
  });
  server.on("connect", (request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head) => {
    const connection = connections.get(socket);
    if (connection === undefined) return void socket.destroy();
    connection.holdsVm(true);
    run(onConnect(connection.vmId, connection.setup === true, request, socket, head));
  });

  server.keepAliveTimeout = IDLE_CONNECTION_MS;

  const maxConnections = options.maxConnectionsPerVm ?? MAX_CONNECTIONS_PER_VM;
  const connectionCounts = new Map<VmId, number>();

  const handle = Effect.fn("VmProxy.handle")(function* ({
    vmId,
    holdsVm,
    setup,
  }: VmProxyConnection) {
    const netSocket = yield* Effect.serviceOption(NodeSocket.NetSocket);
    if (Option.isNone(netSocket)) return;
    const socket = netSocket.value;
    if (socket.closed) return;
    const open = connectionCounts.get(vmId) ?? 0;
    if (open >= maxConnections) {
      // Drops what the guest already sent, so closing doesn't reset the answer away.
      socket.resume();
      socket.end(rawResponse("503 Service Unavailable", tooManyConnections(maxConnections)));
      return;
    }
    connectionCounts.set(vmId, open + 1);
    // On the socket's own close, so a slot frees before the guest sees the connection end.
    socket.once("close", () => {
      const left = (connectionCounts.get(vmId) ?? 1) - 1;
      if (left === 0) connectionCounts.delete(vmId);
      else connectionCounts.set(vmId, left);
    });
    connections.set(socket, { vmId, holdsVm, ...(setup ? { setup } : {}) });
    // Its first request decides again.
    yield* Effect.sync(() => {
      if (socket.bytesRead === 0) holdsVm(false);
    }).pipe(Effect.delay(SILENT_CONNECTION_HOLDS), Effect.forkChild);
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

  const repository = Effect.fn("VmProxy.repository")(function* (vmId: VmId) {
    const threadId = yield* options.thread(vmId, undefined);
    if (threadId === undefined) return undefined;
    const policy = yield* options.policy(threadId);
    const { git, setup } = policy;
    if (git === undefined || git.branch === null) return undefined;
    const gitDirectory = yield* servedGitDirectory(git.workspaceRoot, hostEnv);
    if (gitDirectory === undefined) return undefined;
    yield* gitRoute.refresh(vmId, git, gitDirectory);
    const served = gitRoute.serveOnDisk(vmId, git, gitDirectory);
    if (setup === undefined) return { gitDirectory, branch: git.branch, served };
    return {
      gitDirectory,
      branch: git.branch,
      served,
      setup: {
        projectId: setup.projectId,
        commits: gitRoute.setupCommits(vmId, git, gitDirectory),
        ...(setup.settings.run === "" ? {} : { settings: setup.settings }),
        access: Effect.map(options.policy(threadId), (current) => {
          const key = setupAccessKey(current);
          const askedAt = setupRequests;
          return {
            key,
            own: current.setup?.ownAccess === true,
            kept: Effect.sync(() => {
              const used = [...(setupAccess.get(vmId) ?? [])];
              setupAccess.delete(vmId);
              return used.every(([other, at]) => other === key || at <= askedAt);
            }),
          };
        }),
      },
    };
  });

  const refreshBranches = Effect.fn("VmProxy.refreshBranches")(function* (workspaceRoot: string) {
    const gitDirectory = yield* servedGitDirectory(workspaceRoot, hostEnv);
    if (gitDirectory !== undefined) yield* gitRoute.refreshBranches(workspaceRoot, gitDirectory);
  });

  return {
    handle,
    blocked: Stream.fromPubSub(blockedEvents),
    repository,
    recheck,
    refreshBranches,
  };
});

/** A proxy on 127.0.0.1 for one page that the host's browser draws for a thread. */
export interface VmPageProxy {
  readonly port: number;
  /** The first hosts it refused, for the page's author: `http://<host>` where HTTP was the reason. */
  readonly blocked: ReadonlySet<string>;
  /** Of `asked`, those refused because they, or one that their wildcard covers, are download only. */
  readonly downloadOnly: ReadonlySet<string>;
  /** The first hosts the page asked for of those its thread may reach, also ones refused to pages. */
  readonly asked: ReadonlySet<string>;
  /**
   * What the thread could reach when it started, download-only hosts included, for limits around
   * this one: only a request that gets here is known. What a connection reaches is decided here.
   */
  readonly allowlist: ReadonlyArray<string>;
}

const MAX_BLOCKED_PAGE_HOSTS = 10;
/** The hosts kept of what a VM's pages asked for. */
export const MAX_ASKED_PAGE_HOSTS = 20;

/**
 * Serves a page drawn on the host the network of its thread's guest, minus what only the guest
 * may have: a `CONNECT` passes the same checks, but there are no `*.t3.internal` routes, no
 * credential is ever read or added, and download-only hosts are refused. Closes, with its tunnels,
 * with the scope.
 */
export const servePage = Effect.fn("VmProxy.servePage")(function* (
  options: {
    /** What the thread may reach, read for every `CONNECT`. */
    readonly hosts: Effect.Effect<VmReachableHosts>;
  } & Pick<VmProxyOptions, "lookup" | "dial">,
): Effect.fn.Return<VmPageProxy, VmPageProxyError, Scope.Scope> {
  const lookup = options.lookup ?? systemLookup;
  const dial = options.dial ?? systemDial;
  const blocked = new Set<string>();
  const asked = new Set<string>();
  const downloadOnly = new Set<string>();
  const block = (hostname: string, shown = hostname) => {
    if (blocked.size < MAX_BLOCKED_PAGE_HOSTS) blocked.add(shown);
    return forbiddenBody(unreachable(hostname));
  };
  const run = yield* FiberSet.makeRuntime<never>();
  const server = NodeHttp.createServer((request, response) => {
    const target = requestTarget(request);
    const hostname = target === undefined ? "(invalid host)" : normalizeHostname(target.hostname);
    const text = block(hostname, `http://${hostname}`);
    response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    response.end(text);
  });
  server.on("connect", (request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head) => {
    socket.on("error", () => socket.destroy());
    run(
      Effect.gen(function* () {
        const checked = yield* checkPageConnect({
          authority: request.url ?? "",
          hosts: options.hosts,
          lookup,
        });
        const { hostname } = checked;
        const held = checked.result === "forbidden" && checked.downloadOnly;
        if ((checked.result === "allowed" || held) && asked.size < MAX_ASKED_PAGE_HOSTS) {
          asked.add(hostname);
          if (held) downloadOnly.add(hostname);
        }
        if (checked.result === "forbidden") {
          const text = held ? forbiddenBody(unreachable(hostname)) : block(hostname);
          return void socket.end(rawResponse("403 Forbidden", text));
        }
        if (checked.result === "unresolved") {
          return void socket.end(rawResponse("502 Bad Gateway", unresolvedBody(hostname)));
        }
        if (socket.destroyed) return;
        const upstream = dial({ hostname, port: TUNNEL_PORT, addresses: checked.addresses });
        joinTunnel({ hostname, upstream, socket, head });
      }),
    );
  });
  const connections = new Set<NodeStream.Duplex>();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  yield* Effect.addFinalizer(() =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
      for (const socket of connections) socket.destroy();
    }),
  );
  yield* Effect.callback<void, VmPageProxyError>((resume) => {
    server.once("error", (cause) => resume(Effect.fail(new VmPageProxyError({ cause }))));
    server.listen(0, "127.0.0.1", () => resume(Effect.void));
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new VmPageProxyError({ cause: new Error("The proxy has no port.") });
  }
  const { allowlist, downloadHosts } = yield* options.hosts;
  return {
    port: address.port,
    blocked,
    asked,
    downloadOnly,
    allowlist: [...allowlist, ...downloadHosts.map(({ host }) => host)],
  };
});
