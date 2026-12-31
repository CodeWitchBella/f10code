/**
 * The credential a VM thread's proxy injects for a Codex instance. For a CLI login the host's own
 * Codex is asked about it, in its own home folder and without a turn: it renews the login, since
 * the refresh token rotates and a second spender would sign the user out, and it knows the config,
 * the workspace and the policy that apply. What a VM can't honour is refused, with the reason.
 */
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderVmApiCredential } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { withCodexAppServerClient } from "../CodexProvider.ts";

// Codex renews a stored login 5 minutes before it expires; asking it a minute later means it acts.
const RENEWAL_WINDOW_MS = 4 * 60_000;
/** A login that can't be renewed must not start a Codex for every request of every VM. */
const RENEWAL_RETRY_MS = 60_000;
const VERDICT_MS = { allowed: 60 * 60_000, refused: 5 * 60_000, failed: 30_000 };

const nullable = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema));

const StoredLogin = Schema.fromJsonString(
  Schema.Struct({
    auth_mode: nullable(Schema.String),
    OPENAI_API_KEY: nullable(Schema.String),
    tokens: nullable(
      Schema.Struct({
        id_token: nullable(Schema.String),
        access_token: Schema.String,
        account_id: nullable(Schema.String),
      }),
    ),
  }),
);
const decodeStoredLogin = Schema.decodeUnknownOption(StoredLogin);

const TokenClaims = Schema.fromJsonString(
  Schema.Struct({
    exp: nullable(Schema.Number),
    "https://api.openai.com/auth": nullable(
      Schema.Struct({
        chatgpt_user_id: nullable(Schema.String),
        chatgpt_account_is_fedramp: nullable(Schema.Boolean),
      }),
    ),
  }),
);
const decodeTokenClaims = Schema.decodeUnknownOption(TokenClaims);
const claimsOf = (token: string | null | undefined) =>
  Option.getOrUndefined(
    Result.getSuccess(Base64Url.decodeString(token?.split(".")[1] ?? "")).pipe(
      Option.flatMap(decodeTokenClaims),
    ),
  );

const HostFacts = Schema.Struct({
  account: Schema.Struct({
    account: nullable(Schema.Struct({ type: Schema.String })),
    workspaceRouting: nullable(
      Schema.Struct({
        chatgptAccountId: Schema.String,
        backendOrigin: Schema.String,
        accountRoutingOverride: Schema.String,
      }),
    ),
  }),
  config: Schema.Struct({
    config: Schema.Struct({
      model_provider: nullable(Schema.String),
      model_providers: nullable(
        Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
      ),
      openai_base_url: nullable(Schema.String),
      chatgpt_base_url: nullable(Schema.String),
      cli_auth_credentials_store: nullable(Schema.String),
    }),
    layers: nullable(Schema.Array(Schema.Struct({ name: Schema.Struct({ type: Schema.String }) }))),
  }),
  requirements: Schema.Struct({ requirements: Schema.optional(Schema.Unknown) }),
});
/** What the host's Codex says of its account, its config and the policy it is under. */
type HostFacts = typeof HostFacts.Type;
const decodeHostFacts = Schema.decodeUnknownEffect(HostFacts);

type Launch = Omit<Parameters<typeof withCodexAppServerClient>[0], "cwd">;
/** Asks the host's Codex, which renews its login if it is about to expire, or at once if told to. */
const askHostCodex = Effect.fn("CodexVmCredential.askHostCodex")(
  function* (launch: Launch, { home, renew }: { readonly home: string; readonly renew: boolean }) {
    const { client } = yield* withCodexAppServerClient({
      ...launch,
      // Neither is needed for this, and plugins make Codex fetch their sources at its start.
      launchArgs: `${launch.launchArgs ?? ""} --disable plugins --disable apps`,
      cwd: home,
    });
    // Read untyped: the generated types lack the workspace's routing.
    const account = yield* client.raw.request("account/read", { refreshToken: renew });
    const config = yield* client.raw.request("config/read", { includeLayers: true });
    const requirements = yield* client.raw.request("configRequirements/read");
    return yield* decodeHostFacts({ account, config, requirements });
  },
  Effect.scoped,
  Effect.timeout("30 seconds"),
);

const REFUSED = {
  environment:
    "Codex on the T3 Code host is signed in through CODEX_ACCESS_TOKEN, which VM threads can't use. Remove that variable and sign in to Codex with ChatGPT or an API key.",
  store:
    "Codex on the T3 Code host keeps its login where T3 Code can't read it for VM threads, like the system's keyring. Set cli_auth_credentials_store = \"file\" in Codex's config.toml and sign in to Codex again.",
  kind: "Codex on the T3 Code host has a kind of login that VM threads can't use. Sign in to Codex with ChatGPT or an API key.",
  endpoint:
    "Codex on the T3 Code host is set up to use another model provider or address than OpenAI's own, which VM threads can't use. Change that in Codex's config.toml, or use another provider in this thread.",
  environmentKey: (name: string) =>
    `Codex's config on the T3 Code host takes its API key from ${name}, which is not set for this provider.`,
  policy:
    "Codex on the T3 Code host is under a policy of its workspace or computer, which T3 Code can't apply in a VM. Use another account in this thread.",
  workspace:
    "This ChatGPT workspace needs its requests sent another way than VM threads can send them, for example to one region. Use another account in this thread.",
  outdated:
    "Codex on the T3 Code host is too old to say how its ChatGPT workspace takes requests. Update Codex, then try again.",
  expired:
    "Codex's ChatGPT login on the T3 Code host has expired and could not be renewed. Sign in to Codex there, then try again.",
  failed:
    "Codex on the T3 Code host could not confirm its login for this VM. Check that Codex works there, or sign in to it again, then try again.",
};
const refused = (message: string) => ({ type: "refused", message }) as const;
const CHATGPT_URL = "https://chatgpt.com/backend-api";
const API_URL = "https://api.openai.com/v1";

/** Provider settings that change nothing of what a request holds or where it goes. */
const HARMLESS_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "base_url",
  "wire_api",
  "env_key",
  "env_key_instructions",
  "requires_openai_auth",
  "request_max_retries",
  "stream_max_retries",
  "stream_idle_timeout_ms",
  "websocket_connect_timeout_ms",
  "supports_websockets",
  "supports_standalone_web_search",
]);

type Login = typeof StoredLogin.Type;
/** What the instance may use, without the ChatGPT token, which changes sooner. */
type Verdict =
  | { readonly type: "chatgpt"; readonly accountId: string }
  | Extract<ProviderVmApiCredential, { readonly type: "openAiKey" | "refused" }>
  | { readonly type: "signedOut" };

const sameUrl = (url: string, expected: string) => url.replace(/\/$/u, "") === expected;

const judge = (
  { account: { account, workspaceRouting }, config: { config, layers }, requirements }: HostFacts,
  login: Login | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): Verdict => {
  const variable = (name: string) => environment[name]?.trim() || undefined;
  if (
    (requirements.requirements ?? null) !== null ||
    layers?.some(({ name }) => name.type === "enterpriseManaged")
  ) {
    return refused(REFUSED.policy);
  }
  if (config.chatgpt_base_url && !sameUrl(config.chatgpt_base_url, CHATGPT_URL)) {
    return refused(REFUSED.endpoint);
  }
  const providerId = config.model_provider || "openai";
  if (providerId !== "openai") {
    const provider = config.model_providers?.[providerId] ?? {};
    const { base_url, env_key, requires_openai_auth, wire_api } = provider;
    if (
      typeof base_url !== "string" ||
      !sameUrl(base_url, API_URL) ||
      typeof env_key !== "string" ||
      requires_openai_auth === true ||
      (wire_api ?? "responses") !== "responses" ||
      Object.entries(provider).some(
        ([key, value]) => value !== null && !HARMLESS_PROVIDER_KEYS.has(key),
      )
    ) {
      return refused(REFUSED.endpoint);
    }
    const apiKey = variable(env_key);
    return apiKey === undefined
      ? refused(REFUSED.environmentKey(env_key))
      : { type: "openAiKey", apiKey };
  }
  const isDefaultUrl = (url: string) =>
    !config.openai_base_url || sameUrl(config.openai_base_url, url);
  switch (account?.type) {
    case undefined:
      return { type: "signedOut" };
    case "apiKey": {
      const apiKey = login?.OPENAI_API_KEY;
      if (!apiKey) return refused(REFUSED.store);
      // OpenAI marks the keys of its government service, which has another address.
      if (!isDefaultUrl(API_URL) || /^sk-(?:proj|svcacct)-fedramp-/u.test(apiKey)) {
        return refused(REFUSED.endpoint);
      }
      const organization = variable("OPENAI_ORGANIZATION");
      const project = variable("OPENAI_PROJECT");
      return {
        type: "openAiKey",
        apiKey,
        ...(organization === undefined ? {} : { organization }),
        ...(project === undefined ? {} : { project }),
      };
    }
    case "chatgpt": {
      if (login === undefined) return refused(REFUSED.store);
      if ((login.auth_mode ?? "chatgpt") !== "chatgpt" || !login.tokens) {
        return refused(REFUSED.kind);
      }
      if (!isDefaultUrl(`${CHATGPT_URL}/codex`)) return refused(REFUSED.endpoint);
      if (!workspaceRouting) return refused(REFUSED.outdated);
      // The file holds an older login than the one that Codex has in the keyring.
      if (workspaceRouting.chatgptAccountId !== login.tokens.account_id) {
        return refused(REFUSED.store);
      }
      return workspaceRouting.backendOrigin === "https://chatgpt.com" &&
        workspaceRouting.accountRoutingOverride === "NO_CONSTRAINT" &&
        !claimsOf(login.tokens.id_token)?.["https://api.openai.com/auth"]
          ?.chatgpt_account_is_fedramp
        ? { type: "chatgpt", accountId: workspaceRouting.chatgptAccountId }
        : refused(REFUSED.workspace);
    }
    default:
      return refused(REFUSED.kind);
  }
};

/** The credential of the host's Codex CLI, read again for every request. */
export const makeCodexVmCredential = Effect.fn("makeCodexVmCredential")(function* <
  E extends { readonly _tag: string },
>(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The folder that holds the instance's auth.json and config.toml. */
  readonly home: string;
  readonly askHost: (options: { readonly renew: boolean }) => Effect.Effect<HostFacts, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asking = yield* Semaphore.make(1);
  const configFiles = [
    path.join(input.home, "config.toml"),
    ...["config.toml", "managed_config.toml", "requirements.toml"].map((name) =>
      path.join("/etc/codex", name),
    ),
  ];
  let held: { readonly of: string; readonly verdict: Verdict; readonly until: number } | undefined;
  let tried: { readonly accessToken: string; readonly at: number } | undefined;

  /** The login, and what a verdict on it depends on. */
  const read = Effect.gen(function* () {
    const login = yield* fs.readFileString(path.join(input.home, "auth.json")).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeStoredLogin(text))),
      Effect.orElseSucceed(() => undefined),
    );
    const stamps = yield* Effect.forEach(configFiles, (file) =>
      fs.stat(file).pipe(
        Effect.map(({ mtime, size }) => `${Option.getOrUndefined(mtime)?.getTime()} ${size}`),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const claims = claimsOf(login?.tokens?.access_token);
    return {
      login,
      expiresAt: typeof claims?.exp === "number" ? claims.exp * 1000 : undefined,
      of: [
        stamps,
        login?.auth_mode,
        login?.OPENAI_API_KEY,
        login?.tokens?.account_id,
        claims?.["https://api.openai.com/auth"]?.chatgpt_user_id,
      ].join("\n"),
    };
  });
  type State = Effect.Success<typeof read>;

  const answer = Effect.fnUntraced(function* (
    verdict: Verdict,
    { login, expiresAt }: State,
  ): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    if (verdict.type === "signedOut") return undefined;
    if (verdict.type !== "chatgpt") return verdict;
    const accessToken = login?.tokens?.access_token;
    if (!accessToken || (expiresAt ?? Infinity) <= (yield* Clock.currentTimeMillis)) {
      return refused(REFUSED.expired);
    }
    return { type: "chatgpt", accessToken, accountId: verdict.accountId };
  });

  /** The answer as things stand; undefined when the host's Codex has to be asked first. */
  const settled = Effect.fnUntraced(function* (state: State, rejected: string | undefined) {
    const now = yield* Clock.currentTimeMillis;
    if (held === undefined || held.of !== state.of || held.until <= now) return undefined;
    const accessToken = state.login?.tokens?.access_token;
    const stale =
      held.verdict.type === "chatgpt" &&
      (accessToken === rejected || (state.expiresAt ?? Infinity) - now <= RENEWAL_WINDOW_MS);
    if (stale && !(tried?.accessToken === accessToken && now - tried!.at < RENEWAL_RETRY_MS)) {
      return undefined;
    }
    return { credential: yield* answer(held.verdict, state) };
  });

  return Effect.fn("CodexVmCredential.get")(function* ({
    refresh,
  }: {
    readonly refresh: boolean;
  }): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    if (input.environment.CODEX_ACCESS_TOKEN?.trim()) return refused(REFUSED.environment);
    const before = yield* read;
    const rejected = refresh ? before.login?.tokens?.access_token : undefined;
    const now = yield* settled(before, rejected);
    if (now !== undefined) return now.credential;
    return yield* asking.withPermits(1)(
      Effect.gen(function* () {
        // Another request may have asked while this one waited.
        const current = yield* read;
        const done = yield* settled(current, rejected);
        if (done !== undefined) return done.credential;
        // Without its folder there is no login, and Codex would not start.
        if (!(yield* fs.exists(input.home).pipe(Effect.orElseSucceed(() => false)))) {
          return undefined;
        }
        const at = yield* Clock.currentTimeMillis;
        const accessToken = current.login?.tokens?.access_token;
        const expiring = (current.expiresAt ?? Infinity) - at <= RENEWAL_WINDOW_MS;
        if (accessToken !== undefined && (expiring || accessToken === rejected)) {
          tried = { accessToken, at };
        }
        const facts = yield* (
          input
            // Told to renew a login that it renews by itself, Codex would do it twice.
            .askHost({ renew: accessToken !== undefined && accessToken === rejected && !expiring })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("The host's Codex could not be asked about its login for a VM", {
                  error: error._tag,
                }).pipe(Effect.as(undefined)),
              ),
            )
        );
        const after = yield* read;
        const verdict =
          facts === undefined
            ? refused(REFUSED.failed)
            : judge(facts, after.login, input.environment);
        const lasts =
          facts === undefined
            ? VERDICT_MS.failed
            : verdict.type === "refused"
              ? VERDICT_MS.refused
              : VERDICT_MS.allowed;
        held = { of: after.of, verdict, until: (yield* Clock.currentTimeMillis) + lasts };
        return yield* answer(verdict, after);
      }),
    );
  });
});

/** The same with the Codex that the instance launches. */
export const makeCodexCliVmCredential = Effect.fn("makeCodexCliVmCredential")(function* (input: {
  readonly launch: Launch & { readonly environment: NodeJS.ProcessEnv };
  readonly home: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* makeCodexVmCredential({
    environment: input.launch.environment,
    home: input.home,
    askHost: ({ renew }) =>
      askHostCodex(input.launch, { home: input.home, renew }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
  });
});

/** The credential of a ChatGPT sign-in that T3 holds itself, whose source renews it. */
export const managedCodexVmCredential = (
  access: Effect.Effect<{ readonly accessToken: string }, ProviderSetupError>,
) =>
  access.pipe(
    Effect.map(({ accessToken }) => ({ type: "openAiSharing", accessToken }) as const),
    Effect.catch(({ detail }) => Effect.succeed(refused(detail))),
  );
