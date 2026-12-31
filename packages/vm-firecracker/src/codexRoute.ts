// oxlint-disable effecttsgo/node-builtin-import -- the proxy's routes work on Node's HTTP server.
/**
 * `codex.t3.internal`: what a guest's Codex may ask of ChatGPT or OpenAI's API with the host's login,
 * by exact method and path, since that login can do far more. Codex holds a placeholder login and must never
 * see a 401: it would ask auth.openai.com to renew that placeholder. It tries a WebSocket
 * first and goes on with HTTP at once when that is answered 426.
 */
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { withoutReflectedCredential } from "./credentialRedaction.ts";
import {
  GUEST_REQUEST_HEADERS,
  MAX_COMPARED_BODY_BYTES,
  pipeUpstream,
  readBody,
  withoutHopByHop,
} from "./http.ts";
import {
  makeProviderUpstream,
  type VmCodexCredential,
  type VmProviderOrigin,
} from "./providerUpstream.ts";
import type { Route, RouteRequest, VmNetworkPolicy } from "./VmProxy.ts";

export const VM_CODEX_ROUTE_HOST = "codex.t3.internal";
/** What Codex asks its proxy to connect to for a WebSocket, although it is plain HTTP. */
export const CODEX_WEBSOCKET_AUTHORITY = `${VM_CODEX_ROUTE_HOST}:80`;
/** Codex's `chatgpt_base_url` in a guest. */
export const VM_CODEX_CHATGPT_URL = `http://${VM_CODEX_ROUTE_HOST}/backend-api/`;
/** Codex's `openai_base_url` in a guest, with a ChatGPT login. */
export const VM_CODEX_OPENAI_URL = `${VM_CODEX_CHATGPT_URL}codex`;
/** The same with a login of OpenAI's API. */
export const VM_CODEX_API_URL = `http://${VM_CODEX_ROUTE_HOST}/v1`;

const CHATGPT_ORIGIN: VmProviderOrigin = { host: "chatgpt.com", port: 443 };
const API_ORIGIN: VmProviderOrigin = { host: "api.openai.com", port: 443 };
/** Each request that a guest may make, and the logins it is made with. */
const REQUESTS: ReadonlyMap<string, ReadonlyArray<VmCodexCredential["type"]>> = new Map([
  ["POST /backend-api/codex/responses", ["chatgpt"]],
  ["GET /backend-api/codex/models", ["chatgpt"]],
  // Codex runs the web searches of most models itself.
  ["POST /backend-api/codex/alpha/search", ["chatgpt"]],
  ["POST /v1/responses", ["openAiKey", "openAiSharing"]],
  ["GET /v1/models", ["openAiKey", "openAiSharing"]],
  ["POST /v1/alpha/search", ["openAiKey"]],
]);
// Codex asks for these by itself and does without: no notice in the thread.
const REFUSED_QUIETLY = new Set(["GET /backend-api/wham/settings/user"]);
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const SIGNED_OUT_MESSAGE =
  "T3 Code has no login on its host for this thread's Codex, or OpenAI refused it. Sign in to Codex on the T3 Code host, then try again.";
const CHANGED_LOGIN_MESSAGE =
  "This thread's Codex started with another kind of login than the one its T3 Code host has now. Send the message again, so that Codex restarts with it.";

/**
 * The headers Codex's model requests are made of. Any other stays with the guest: whose account a
 * request is for is the host's to say.
 */
const FORWARDED_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "content-encoding",
  "content-type",
  "openai-beta",
  "originator",
  "session-id",
  "session_id",
  "thread-id",
  "user-agent",
  "version",
  "x-client-request-id",
  "x-codex-beta-features",
  "x-codex-exclude",
  "x-codex-exclude-stream-fields",
  "x-codex-guardian",
  "x-codex-installation-id",
  "x-codex-parent-thread-id",
  "x-codex-routing-hint",
  "x-codex-turn-metadata",
  "x-codex-turn-state",
  "x-codex-window-id",
  "x-openai-internal-codex-responses-lite",
  "x-openai-memgen-request",
  "x-openai-subagent",
  "x-responsesapi-include-timing-metrics",
]);
/** Dropped without a word, since every guest sends them: they are the proxy's own to set. */
const EXPECTED_HEADERS: ReadonlySet<string> = new Set([
  ...GUEST_REQUEST_HEADERS,
  "accept-encoding",
  "connection",
  "proxy-authorization",
  "proxy-connection",
]);
/** A guest picks the names, so only so many are worth a line. */
const MAX_LOGGED_HEADERS = 50;
/** How long a tunnel for a WebSocket may be silent, in which there is nothing to do but refuse. */
const WEBSOCKET_TUNNEL_IDLE_MS = 10_000;

const errorJson = (message: string) => JSON.stringify({ error: { message } });
const answerJson = (response: NodeHttp.ServerResponse, status: number, message: string) =>
  Effect.sync(() => {
    if (response.headersSent) return void response.destroy();
    const text = errorJson(message);
    response.shouldKeepAlive = false;
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    response.end(text);
  });

const answerUpgradeRequired = (response: NodeHttp.ServerResponse) => {
  response.shouldKeepAlive = false;
  response.writeHead(426, { "content-length": 0 });
  response.end();
};

const secretOf = (login: VmCodexCredential) =>
  login.type === "openAiKey" ? login.apiKey : login.accessToken;

const credentialHeaders = (login: VmCodexCredential) => [
  { name: "authorization", value: `Bearer ${secretOf(login)}` },
  ...Object.entries({
    "chatgpt-account-id": login.type === "chatgpt" ? login.accountId : undefined,
    "openai-organization": login.type === "openAiKey" ? login.organization : undefined,
    "openai-project": login.type === "openAiKey" ? login.project : undefined,
  }).flatMap(([name, value]) => (value === undefined ? [] : [{ name, value }])),
];
/** What an answer can say of the host's account. */
const WITHHELD_ANSWER_HEADERS = ["set-cookie", "openai-organization", "openai-project"];

export const makeCodexRoute = Effect.fnUntraced(function* (options: {
  readonly policy: (threadId: ThreadId) => Effect.Effect<VmNetworkPolicy>;
  readonly origin?: VmProviderOrigin;
}) {
  const chatGpt = yield* makeProviderUpstream(options.origin ?? CHATGPT_ORIGIN);
  const api = yield* makeProviderUpstream(options.origin ?? API_ORIGIN);

  const loggedHeaders = new Set<string>();
  const forwardedHeaders = Effect.fnUntraced(function* (request: NodeHttp.IncomingMessage) {
    const all = Object.entries(withoutHopByHop(request.headers, [...EXPECTED_HEADERS]));
    const dropped = all.flatMap(([name]) =>
      FORWARDED_HEADERS.has(name) || loggedHeaders.has(name) ? [] : [name.slice(0, 100)],
    );
    if (dropped.length > 0 && loggedHeaders.size < MAX_LOGGED_HEADERS) {
      for (const name of dropped) loggedHeaders.add(name);
      yield* Effect.logWarning("Left headers out of a request from Codex in a VM", { dropped });
    }
    return Object.fromEntries(all.filter(([name]) => FORWARDED_HEADERS.has(name)));
  });

  const route: Route = Effect.fn("VmProxy.codexRoute")(
    function* ({ threadId, request, response, target, deny }: RouteRequest) {
      const asked = `${request.method ?? ""} ${target.pathname}`;
      if (request.headers.upgrade !== undefined) return answerUpgradeRequired(response);
      if (REFUSED_QUIETLY.has(asked)) return yield* answerJson(response, 404, "Not found.");
      const logins = REQUESTS.get(asked);
      if (logins === undefined) {
        return yield* deny(`${target.hostname} only answers Codex's model requests`);
      }
      const body = yield* readBody(request, MAX_REQUEST_BYTES);
      if (body === undefined) return yield* answerJson(response, 413, "The request is too large.");
      const policy = yield* options.policy(threadId);
      /** The host's login as it is now, or why there is none for this request. */
      const loginNow = (asked: Parameters<typeof policy.providerCredential>[0]) =>
        Effect.map(policy.providerCredential(asked), (credential) => {
          switch (credential?.type) {
            case "chatgpt":
            case "openAiKey":
            case "openAiSharing":
              return logins.includes(credential.type) ? credential : CHANGED_LOGIN_MESSAGE;
            case "refused":
              return credential.message;
            // Another provider's login never goes to OpenAI.
            default:
              return SIGNED_OUT_MESSAGE;
          }
        });
      const credential = yield* loginNow({ refresh: false });
      if (typeof credential === "string") return yield* answerJson(response, 403, credential);
      const path =
        request.method === "GET" ? `${target.pathname}${target.search}` : target.pathname;
      const guestHeaders = yield* forwardedHeaders(request);
      const send = (login: VmCodexCredential) =>
        (login.type === "chatgpt" ? chatGpt : api).send({
          method: request.method ?? "",
          path,
          headers: {
            ...guestHeaders,
            "content-length": body.length,
            ...Object.fromEntries(credentialHeaders(login).map(({ name, value }) => [name, value])),
          },
          body,
        });
      let sent = credential;
      let answer = yield* send(credential);
      // A 401 means the request was not processed, so it is safe to send again once.
      if (answer.statusCode === 401) {
        const renewed = yield* loginNow({ refresh: true, rejected: secretOf(credential) });
        if (typeof renewed === "string") {
          answer.resume();
          return yield* answerJson(response, 403, renewed);
        }
        if (secretOf(renewed) !== secretOf(credential)) {
          answer.resume();
          sent = renewed;
          answer = yield* send(renewed);
        }
      }
      if (answer.statusCode === 401) {
        answer.resume();
        return yield* answerJson(response, 403, SIGNED_OUT_MESSAGE);
      }
      const { statusMessage, headers } = credentialHeaders(sent).reduce(
        (cleaned, header) =>
          withoutReflectedCredential(cleaned, header, {
            path,
            headers: guestHeaders,
            body: body.subarray(0, MAX_COMPARED_BODY_BYTES),
          }),
        {
          statusMessage: answer.statusMessage,
          headers: withoutHopByHop(answer.headers, WITHHELD_ANSWER_HEADERS),
        },
      );
      response.writeHead(answer.statusCode ?? 502, statusMessage, headers);
      pipeUpstream(answer, response);
    },
    (effect, { response }) =>
      effect.pipe(Effect.catch(() => answerJson(response, 502, "T3 Code could not reach OpenAI."))),
  );

  const webSockets = NodeHttp.createServer((_request, response) => answerUpgradeRequired(response));
  webSockets.setTimeout(WEBSOCKET_TUNNEL_IDLE_MS);
  return {
    route,
    /** Accepts a tunnel for a WebSocket, in which every request is answered 426. */
    refuseWebSocket: (socket: NodeStream.Duplex, head: Buffer) => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) socket.unshift(head);
      webSockets.emit("connection", socket);
    },
  };
});
