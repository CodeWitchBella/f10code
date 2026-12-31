// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- A plain HTTPS server beside the harness, like scripted-claude.ts.
/**
 * Stands in for ChatGPT and OpenAI's API in `vp run vm:prove:codex`. A prompt `Run: <command>` gets
 * one shell call, `Search: <query>` one web search, `Call: <tool> <json>` one MCP call,
 * `Spawn: <task>` a subagent of Codex's own that is waited for, and any other a reply, so a run
 * needs no login and no model. The logins it makes up, its key and its certificate last one run.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { CODEX_PROOF_MODEL, SCRIPTED_HOSTS } from "../../apps/server/scripts/vm-codex/proof.ts";

interface Tool {
  readonly type: string;
  readonly name?: string;
  readonly description?: string;
  /** A namespace's. */
  readonly tools?: ReadonlyArray<Tool>;
}
interface Item {
  readonly type: string;
  readonly tools?: ReadonlyArray<Tool>;
  readonly role?: string;
  readonly content?: ReadonlyArray<{
    readonly type?: string;
    readonly text?: string;
    /** Holds a subagent's task, which this server gets as it was written. */
    readonly encrypted_content?: string;
  }>;
  readonly output?: unknown;
}
interface ResponsesRequest {
  readonly model?: string;
  readonly input: ReadonlyArray<Item>;
  readonly tools?: ReadonlyArray<Tool>;
  readonly text?: {
    readonly format?: {
      readonly schema?: {
        readonly properties?: Readonly<Record<string, { readonly type?: string }>>;
      };
    };
  } | null;
}

/** One request as the scripted server saw it. Never holds a login, only whose it was. */
export interface SeenRequest {
  readonly asked: string;
  /** The label of the login it came with; undefined for one that isn't valid. */
  readonly login: string | undefined;
  readonly session: string | undefined;
  readonly prompt?: string;
  /** What Codex and T3 Code told the model, without the user's words. */
  readonly instructions?: string;
  readonly images?: number;
  /** The keys of the JSON that the reply has to be, for a title or a branch name. */
  readonly keys?: ReadonlyArray<string>;
  /** Every prompt of the conversation that has a command. */
  readonly history?: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<string>;
  readonly output?: string;
}

const textOf = (item: Item) =>
  (item.content ?? [])
    .map(({ text = "", encrypted_content = "" }) => text || encrypted_content)
    .join("\n");

/** Starts what the scripted model asks for: `prompt` has its command, or a subagent's task has. */
const ORDER = /^(Run|Search|Call|Spawn): (.*)$/mu;
/** What Codex adds as if the user had said it, such as the project's AGENTS.md. */
const isEnvironment = (item: Item) => item.role === "user" && /^(?:<|# AGENTS)/u.test(textOf(item));
const isOrder = (item: Item) =>
  (item.role === "user" || item.type === "agent_message") && ORDER.test(textOf(item));

/** Decides from the last prompt and the calls made since. */
const answer = ({ input, tools = [], text: form }: ResponsesRequest) => {
  const at = input.findLastIndex((item) => item.role === "user" || isOrder(item));
  const prompt = at < 0 ? "" : textOf(input[at]!);
  const outputs = input.slice(at + 1).filter(({ type }) => type.endsWith("_output"));
  const output = outputs.at(-1)?.output;
  const [, order, asked = ""] = ORDER.exec(prompt) ?? [];
  // Most models get their tools as a first item of the input.
  const offered = [...tools, ...input.flatMap((item) => item.tools ?? [])];
  const each = offered.flatMap((tool) => tool.tools ?? [tool]);
  const names = [
    ...each.map(({ name, type }) => name ?? type),
    // What a script of the model's can call, by its declarations in the description of `exec`.
    ...each.flatMap(({ name, description = "" }) =>
      name === "exec"
        ? [...description.matchAll(/^declare const tools: \{ (\w+)\(/gmu)].map((at) => at[1]!)
        : [],
    ),
  ];
  const said = output === undefined ? undefined : JSON.stringify(output);
  const properties = form?.format?.schema?.properties ?? {};
  const keys = Object.keys(properties);
  const id = NodeCrypto.randomUUID();
  const reply = (text: string) => ({
    type: "message",
    role: "assistant",
    id: `msg_${id}`,
    content: [{ type: "output_text", text }],
  });
  const code = (input: string) => ({
    type: "custom_tool_call",
    id: `ctc_${id}`,
    call_id: `call_${id}`,
    namespace: "functions",
    name: "exec",
    input,
  });
  const call = (name: string, args: string, namespace?: string) => ({
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    ...(namespace === undefined ? {} : { namespace }),
    name,
    arguments: args,
  });
  const act = () => {
    if (keys.length > 0) {
      return reply(
        JSON.stringify(
          Object.fromEntries(
            keys.map((key) => [
              key,
              properties[key]?.type === "boolean" ? false : `scripted ${key}`,
            ]),
          ),
        ),
      );
    }
    if (order === "Spawn" && outputs.length < 2) {
      return outputs.length === 0
        ? call(
            "spawn_agent",
            JSON.stringify({ task_name: "scripted", message: asked }),
            "collaboration",
          )
        : call("wait_agent", JSON.stringify({ timeout_ms: 60_000 }), "collaboration");
    }
    if (order === undefined || said !== undefined) {
      return reply(said === undefined ? "scripted reply" : `scripted done: ${said}`);
    }
    if (order === "Call") {
      const [, namespace, name = "", args = ""] = /^(mcp__\w+?)__(\w+) (.*)$/u.exec(asked) ?? [];
      return offered.some((tool) => tool.name === namespace && tool.type === "namespace")
        ? call(name, args, namespace)
        : code(`text(JSON.stringify(await tools.${namespace}__${name}(${args})));`);
    }
    if (order === "Search") {
      return code(
        `text(JSON.stringify(await tools.web__run(${JSON.stringify({ search_query: [{ q: asked }] })})));`,
      );
    }
    if (names.includes("exec")) {
      return code(`text(await tools.exec_command(${JSON.stringify({ cmd: asked })}));`);
    }
    return names.includes("exec_command")
      ? call("exec_command", JSON.stringify({ cmd: asked }))
      : call("shell_command", JSON.stringify({ command: asked }));
  };
  return { prompt, names, keys, output: said, item: act() };
};

const fragment = (contents: string | undefined) =>
  contents === undefined
    ? null
    : { enterprise_managed: [{ id: "policy", name: "policy", contents }] };
const base64Url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (kind: string) => `vm-prove-${kind}-${NodeCrypto.randomBytes(24).toString("hex")}`;

/** What the account's workspace wants of every Codex, in TOML; or its server can't say. */
type ManagedPolicy = { readonly config?: string; readonly requirements?: string } | "unavailable";

/** A made-up ChatGPT account, and its tokens as the scripted sign-in last gave them out. */
interface Account {
  readonly label: string;
  readonly id: string;
  readonly plan: string;
  readonly routing: object;
  readonly policy: ManagedPolicy | undefined;
  accessToken: string;
  /** When each one ends. A renewal ends none, which Codex leaves open: it renews before the end. */
  readonly expiries: Map<string, number>;
  refreshToken: string;
  /** Set once it signed out everywhere: its tokens are worth nothing. */
  revoked: boolean;
}

export interface ScriptedAccount {
  readonly id: string;
  /** What Codex keeps in its home folder for this login. */
  readonly authJson: () => string;
  /** Its access token stops working before its time. The refresh token still does. */
  readonly dropAccess: () => void;
  readonly revoke: () => void;
  /** New tokens for the same account, as a sign-in after that gets. */
  readonly signInAgain: () => void;
}

export interface ScriptedOpenAi {
  readonly port: number;
  /**
   * An HTTP proxy that takes the host's Codex to this server, by OpenAI's real names. What isn't a
   * tunnel gets this server's own answers, without TLS.
   */
  readonly proxyPort: number;
  /** The CA certificate, in PEM, that the server under test trusts for this address alone. */
  readonly certificate: string;
  readonly certificateFile: string;
  readonly account: (input: {
    readonly label: string;
    readonly plan?: string;
    /** Its token has only this long left. The next one is good for days. */
    readonly expiresInMs?: number;
    readonly routing?: object;
    readonly policy?: ManagedPolicy;
  }) => ScriptedAccount;
  /** A key or token that OpenAI's API takes, not ChatGPT. */
  readonly apiToken: (label: string) => string;
  /** Every login made so far, for a search in a guest. */
  readonly secrets: () => ReadonlyArray<string>;
  readonly seen: ReadonlyArray<SeenRequest>;
  /** The renewals asked for, by whose login; "refused" for a dead one, "reused" for a spent one. */
  readonly renewals: ReadonlyArray<string>;
  /** Has the sign-in server spend the refresh token at once, and answer only this much later. */
  readonly delayRenewals: (ms: number) => void;
  readonly close: () => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Listens on free ports of 127.0.0.1; its certificate and private key go into `directory`. */
export const startScriptedOpenAi = async (directory: string): Promise<ScriptedOpenAi> => {
  const certificateFile = NodePath.join(directory, "scripted-openai.pem");
  const keyFile = NodePath.join(directory, "scripted-openai.key");
  const authorityKey = NodePath.join(directory, "scripted-openai-ca.key");
  const leafFile = NodePath.join(directory, "scripted-openai-leaf.pem");
  const names = ["IP:127.0.0.1", ...SCRIPTED_HOSTS.map((host) => `DNS:${host}`)].join(",");
  // Codex refuses a server whose certificate is also the authority.
  for (const request of [
    `-subj /CN=vm-prove-ca -keyout ${authorityKey} -out ${certificateFile}`,
    `-subj /CN=vm-prove -keyout ${keyFile} -out ${leafFile} -CA ${certificateFile} -CAkey ${authorityKey} -addext basicConstraints=critical,CA:FALSE -addext subjectAltName=${names}`,
  ]) {
    NodeChildProcess.execFileSync(
      "openssl",
      `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 ${request}`.split(
        " ",
      ),
      { stdio: "ignore" },
    );
  }
  const certificate = NodeFS.readFileSync(certificateFile, "utf8");
  const seen: Array<SeenRequest> = [];
  const renewals: Array<string> = [];
  const secrets: Array<string> = [];
  const accounts: Array<Account> = [];
  const apiTokens = new Map<string, string>();
  const spentRefreshTokens = new Set<string>();
  let renewalDelayMs = 0;

  const secret = (value: string) => {
    secrets.push(value);
    return value;
  };
  const accessTokenFor = (id: string, plan: string, expiresInMs: number) =>
    secret(
      [
        base64Url({ alg: "none" }),
        base64Url({
          email: "vm-prove@example.com",
          exp: Math.floor((Date.now() + expiresInMs) / 1000),
          "https://api.openai.com/auth": {
            chatgpt_plan_type: plan,
            chatgpt_user_id: `user-${id}`,
            chatgpt_account_id: id,
          },
        }),
        base64Url(token("signature")),
      ].join("."),
    );

  const grantAccess = (account: Account, expiresInMs: number) => {
    account.accessToken = accessTokenFor(account.id, account.plan, expiresInMs);
    account.expiries.set(account.accessToken, Date.now() + expiresInMs);
  };

  const respond: NodeHttp.RequestListener = (request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { headers } = request;
      const asked = `${request.method} ${request.url?.split("?")[0]}`;
      const raw = Buffer.concat(chunks);
      const body = () =>
        JSON.parse(
          (headers["content-encoding"] === "zstd"
            ? NodeZlib.zstdDecompressSync(raw)
            : raw
          ).toString("utf8"),
        ) as unknown;
      const session = [headers["session_id"] ?? headers["session-id"]].flat()[0];
      const json = (status: number, answered: object) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answered));
      };

      if (asked === "POST /oauth/token") {
        const { refresh_token: spent = "" } = body() as { refresh_token?: string };
        const renewed = accounts.find(
          ({ refreshToken, revoked }) => !revoked && refreshToken === spent,
        );
        const reused = spentRefreshTokens.has(spent);
        renewals.push(renewed?.label ?? (reused ? "reused" : "refused"));
        if (renewed === undefined) {
          const code = reused ? "refresh_token_reused" : "refresh_token_invalidated";
          return json(401, { error: { code } });
        }
        spentRefreshTokens.add(spent);
        grantAccess(renewed, 10 * DAY_MS);
        renewed.refreshToken = secret(token("refresh"));
        const { accessToken, refreshToken } = renewed;
        setTimeout(
          () =>
            json(200, {
              id_token: accessToken,
              access_token: accessToken,
              refresh_token: refreshToken,
            }),
          renewalDelayMs,
        );
        return;
      }

      const bearer = headers.authorization?.replace(/^Bearer /u, "") ?? "";
      const account = accounts.find(
        ({ expiries, id, revoked }) =>
          !revoked &&
          (expiries.get(bearer) ?? 0) > Date.now() &&
          headers["chatgpt-account-id"] === id,
      );
      const login = asked.includes(" /v1/") ? apiTokens.get(bearer) : account?.label;
      if (login === undefined) {
        seen.push({ asked, login, session });
        return json(401, { error: { message: "not a login of this run" } });
      }
      switch (asked) {
        case "GET /backend-api/wham/accounts/check":
          seen.push({ asked, login, session });
          return json(200, {
            accounts: [
              {
                id: account?.id,
                plan_type: account?.plan,
                is_deactivated: false,
                is_fedramp_compliant_workspace: false,
                workspace_backend_origin: "NO_CONSTRAINT",
                account_routing_override: "NO_CONSTRAINT",
                ...account?.routing,
              },
            ],
          });
        case "GET /backend-api/wham/config/bundle":
          seen.push({ asked, login, session });
          if (account?.policy === "unavailable") return json(503, {});
          return json(200, {
            config_toml: fragment(account?.policy?.config),
            requirements_toml: fragment(account?.policy?.requirements),
          });
        case "GET /backend-api/wham/usage":
          seen.push({ asked, login, session });
          return json(200, {
            plan_type: account?.plan,
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: {
                used_percent: 42,
                limit_window_seconds: 5 * 60 * 60,
                reset_after_seconds: 60 * 60,
                reset_at: Math.floor(Date.now() / 1000) + 60 * 60,
              },
            },
          });
        case "GET /v1/models":
          seen.push({ asked, login, session });
          return json(200, {
            models: [{ slug: CODEX_PROOF_MODEL, display_name: "Scripted", visibility: "list" }],
          });
        case "POST /backend-api/codex/alpha/search":
        case "POST /v1/alpha/search":
          seen.push({ asked, login, session, prompt: JSON.stringify(body()).slice(0, 2000) });
          return json(200, { output: "scripted search result", results: [] });
        case "POST /backend-api/codex/responses":
        case "POST /v1/responses":
          break;
        default:
          seen.push({ asked, login, session });
          return json(404, { error: { message: "not in the script" } });
      }
      const conversation = body() as ResponsesRequest;
      const { prompt, names, keys, output, item } = answer(conversation);
      seen.push({
        asked,
        login,
        session,
        prompt: prompt.slice(0, 1000),
        instructions: conversation.input
          .flatMap((turn) =>
            turn.role === "developer" || isEnvironment(turn) ? [textOf(turn)] : [],
          )
          .join("\n"),
        images: conversation.input.flatMap(({ content }) =>
          (content ?? []).filter(({ type }) => type === "input_image"),
        ).length,
        ...(keys.length === 0 ? {} : { keys }),
        history: conversation.input.flatMap((turn) => {
          return isOrder(turn) ? [textOf(turn).slice(0, 200)] : [];
        }),
        tools: names,
        ...(output === undefined ? {} : { output: output.slice(0, 600) }),
      });
      const id = `resp_${NodeCrypto.randomUUID()}`;
      const usage = {
        input_tokens: 10,
        input_tokens_details: null,
        output_tokens: 20,
        output_tokens_details: null,
        total_tokens: 30,
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, usage } },
      ]) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  };
  const server = NodeHttps.createServer(
    { key: NodeFS.readFileSync(keyFile), cert: NodeFS.readFileSync(leafFile) },
    respond,
  );
  const listen = async (listener: NodeNet.Server) => {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => resolve());
    });
    const address = listener.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  };
  const port = await listen(server);

  const tunnels = new Set<NodeNet.Socket>();
  const proxy = NodeHttp.createServer(respond);
  proxy.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
    const [host = "", to] = (request.url ?? "").split(":");
    if (to !== "443" || !SCRIPTED_HOSTS.includes(host)) {
      return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const upstream = NodeNet.connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      tunnels.add(socket);
      socket.on("error", () => other.destroy());
      socket.on("close", () => {
        tunnels.delete(socket);
        other.destroy();
      });
    }
  });
  const proxyPort = await listen(proxy);

  return {
    port,
    proxyPort,
    certificate,
    certificateFile,
    seen,
    renewals,
    secrets: () => secrets,
    apiToken: (label) => {
      const made = secret(token("api"));
      apiTokens.set(made, label);
      return made;
    },
    account: ({ label, plan = "pro", expiresInMs = 10 * DAY_MS, routing = {}, policy }) => {
      const id = secret(`vm-prove-account-${NodeCrypto.randomBytes(12).toString("hex")}`);
      const account: Account = {
        label,
        id,
        plan,
        routing,
        policy,
        accessToken: "",
        expiries: new Map(),
        refreshToken: secret(token("refresh")),
        revoked: false,
      };
      grantAccess(account, expiresInMs);
      accounts.push(account);
      return {
        id,
        authJson: () =>
          JSON.stringify({
            auth_mode: "chatgpt",
            OPENAI_API_KEY: null,
            tokens: {
              id_token: account.accessToken,
              access_token: account.accessToken,
              refresh_token: account.refreshToken,
              account_id: id,
            },
            last_refresh: new Date().toISOString(),
          }),
        dropAccess: () => {
          account.expiries.clear();
          grantAccess(account, 10 * DAY_MS);
        },
        revoke: () => {
          account.revoked = true;
        },
        signInAgain: () => {
          account.revoked = false;
          account.expiries.clear();
          grantAccess(account, 10 * DAY_MS);
          account.refreshToken = secret(token("refresh"));
        },
      };
    },
    delayRenewals: (ms) => {
      renewalDelayMs = ms;
    },
    close: () => {
      proxy.close();
      for (const socket of tunnels) socket.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
};
