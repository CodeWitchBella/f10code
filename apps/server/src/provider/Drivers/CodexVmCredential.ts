/**
 * The credential a VM thread's proxy injects for a Codex instance. For a CLI login the host's own
 * Codex is asked about it, in its own home folder and without a turn: it renews the login, since
 * the refresh token rotates and a second spender would sign the user out, and it knows the config,
 * the workspace and the policy that apply. What a VM can't honour is refused, with the reason.
 */
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderVmApiCredential } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { withCodexAppServerClient } from "../CodexProvider.ts";

const RENEWAL_WINDOW_MS = 10 * 60_000;
/**
 * From 5 minutes before the end Codex renews a stored login at its start, inside 20 seconds. When
 * those pass it spends the same refresh token again, so it is told to renew before that.
 */
const CODEX_RENEWS_MS = 6 * 60_000;
/** A login that can't be renewed must not start a Codex for every request of every VM. */
const RENEWAL_RETRY_MS = 60_000;
/** After renewing because OpenAI refused the token: a guest may be able to have that happen. */
const REJECTED_RENEWAL_RETRY_MS = 10 * 60_000;
const VERDICT_MS = { allowed: 60 * 60_000, refused: 5 * 60_000, uncertain: 30_000 };
/** How long a login that was fine stays so while the host's Codex can't be asked again. */
const UNCONFIRMED_MS = 10 * 60_000;
/**
 * Codex gives its sign-in server 45 seconds and the workspace lookup 15. A server's stop waits for
 * this, and systemd kills one after 90 seconds.
 */
const ASK_LIMIT = "75 seconds";
/** How long a request waits for an answer. The asking goes on without it. */
const WAIT_LIMIT = "30 seconds";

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
        chatgpt_account_is_fedramp: Schema.optional(Schema.Boolean),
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
    // These two say whether a policy applies, so an answer without them says nothing.
    layers: Schema.Array(Schema.Struct({ name: Schema.Struct({ type: Schema.String }) })),
  }),
  requirements: Schema.Struct({ requirements: Schema.Unknown }),
});
/** What the host's Codex says of its account, its config and the policy it is under. */
type HostFacts = typeof HostFacts.Type;
const decodeHostFacts = Schema.decodeUnknownOption(HostFacts);

/**
 * Whether a Codex on the host may renew the login: only one that is asked under its home's lock.
 * Two at a time would both spend the refresh token, which can sign the user out.
 */
export const MayRenewHostLogin = Context.Reference<boolean>("t3/CodexVmCredential/MayRenew", {
  defaultValue: () => false,
});
/** Where an instance puts what renews its login, for the processes that may not. */
export const HostLoginRenewal = Context.Reference<
  Deferred.Deferred<Effect.Effect<void>> | undefined
>("t3/CodexVmCredential/HostLoginRenewal", { defaultValue: () => undefined });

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
    return { account, config, requirements };
  },
  Effect.scoped,
  Effect.timeout(ASK_LIMIT),
  Effect.provideService(MayRenewHostLogin, true),
);

export const LOGIN_IN_ENVIRONMENT =
  "Codex on the T3 Code host is signed in through CODEX_ACCESS_TOKEN, which VM threads can't use. Remove that variable and sign in to Codex with ChatGPT or an API key.";
export const LOGIN_NOT_IN_FILE =
  "Codex on the T3 Code host keeps its login where T3 Code can't read it for VM threads, like the system's keyring. Set cli_auth_credentials_store = \"file\" in Codex's config.toml and sign in to Codex again.";

const REFUSED = {
  environment: LOGIN_IN_ENVIRONMENT,
  store: LOGIN_NOT_IN_FILE,
  unreadable:
    "T3 Code can't read auth.json, the file with Codex's login on its host. Check the file's permissions, then try again.",
  kind: "Codex on the T3 Code host has a kind of login that VM threads can't use. Sign in to Codex with ChatGPT or an API key.",
  endpoint:
    "Codex on the T3 Code host is set up to use another model provider or address than OpenAI's own, which VM threads can't use. Change that in Codex's config.toml, or use another provider in this thread.",
  environmentKey: (name: string) =>
    `Codex's config on the T3 Code host takes its API key from ${name}, which is not set for this provider.`,
  policy:
    "Codex on the T3 Code host is under a policy of its workspace or computer, which T3 Code can't apply in a VM. Use another account in this thread.",
  workspace:
    "This ChatGPT workspace needs its requests sent another way than VM threads can send them, for example to one region. Use another account in this thread.",
  token:
    "T3 Code can't tell which ChatGPT workspace Codex's login on its host is for. Sign in to Codex there again, then try again.",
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
    layers.some(({ name }) => name.type === "enterpriseManaged")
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
        workspaceRouting.accountRoutingOverride === "NO_CONSTRAINT"
        ? { type: "chatgpt", accountId: workspaceRouting.chatgptAccountId }
        : refused(REFUSED.workspace);
    }
    default:
      return refused(REFUSED.kind);
  }
};

interface Asked {
  /** The token that OpenAI refused. */
  readonly rejected?: string | undefined;
  /** For the login's sake alone: the answer says nothing. */
  readonly onlyRenew?: boolean;
}

/** What the instances with one CODEX_HOME share: its refresh token works once, for one of them. */
interface HomeRenewals {
  readonly asking: Semaphore.Semaphore;
  tried:
    | {
        readonly account: string;
        readonly at: number;
        readonly rejected: { readonly at: number; readonly renewed: boolean } | undefined;
      }
    | undefined;
}
const Homes = Context.Reference<Map<string, HomeRenewals>>("t3/CodexVmCredential/Homes", {
  defaultValue: () => new Map(),
});

/** The credential of the host's Codex CLI, read again for every request. */
export const makeCodexVmCredential = Effect.fn("makeCodexVmCredential")(function* <
  E extends { readonly _tag: string },
>(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The folder that holds the instance's auth.json and config.toml. */
  readonly home: string;
  /** Codex's own answers. Ending this while it renews the login would sign the user out. */
  readonly askHost: (options: { readonly renew: boolean }) => Effect.Effect<unknown, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homes = yield* Homes;
  const configFiles = [
    path.join(input.home, "config.toml"),
    ...["config.toml", "managed_config.toml", "requirements.toml"].map((name) =>
      path.join("/etc/codex", name),
    ),
  ];
  let held:
    | {
        readonly of: string;
        /** The login's file, which a new sign-in changes. */
        readonly text: string | undefined;
        readonly verdict: Verdict;
        readonly at: number;
        readonly until: number;
      }
    | undefined;
  let closed = false;

  const renewalsOf = Effect.map(
    fs.realPath(input.home).pipe(Effect.orElseSucceed(() => path.resolve(input.home))),
    (home) => {
      const known = homes.get(home);
      if (known !== undefined) return known;
      const made: HomeRenewals = { asking: Semaphore.makeUnsafe(1), tried: undefined };
      homes.set(home, made);
      return made;
    },
  );
  // A renewal that has started must save the new login, also when the server stops.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const { asking } = yield* renewalsOf;
      yield* asking.withPermits(1)(Effect.void);
    }),
  );

  /** The login, and what a verdict on it depends on. */
  const read = Effect.gen(function* () {
    const file = yield* fs.readFileString(path.join(input.home, "auth.json")).pipe(
      Effect.map((text) => ({ text, readable: true })),
      Effect.catch(({ reason }) =>
        Effect.succeed({ text: undefined, readable: reason._tag === "NotFound" }),
      ),
    );
    const login =
      file.text === undefined ? undefined : Option.getOrUndefined(decodeStoredLogin(file.text));
    const stamps = yield* Effect.forEach(configFiles, (name) =>
      fs.stat(name).pipe(
        Effect.map(({ mtime, size }) => `${Option.getOrUndefined(mtime)?.getTime()} ${size}`),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const accessToken = login?.tokens?.access_token;
    const claims = claimsOf(accessToken);
    const account = `${login?.tokens?.account_id} ${claims?.["https://api.openai.com/auth"]?.chatgpt_user_id}`;
    return {
      ...file,
      login,
      accessToken,
      account,
      expiresAt: typeof claims?.exp === "number" ? claims.exp * 1000 : undefined,
      of: [stamps, login?.auth_mode, login?.OPENAI_API_KEY, account].join("\n"),
    };
  });
  type State = Effect.Success<typeof read>;

  const answer = Effect.fnUntraced(function* (
    verdict: Verdict,
    { login, accessToken, expiresAt }: State,
  ): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    if (verdict.type === "signedOut") return undefined;
    if (verdict.type !== "chatgpt") return verdict;
    if (!accessToken || (expiresAt ?? Infinity) <= (yield* Clock.currentTimeMillis)) {
      return refused(REFUSED.expired);
    }
    // After a switch of workspaces the ID token is still about the last one.
    const claims = [login?.tokens?.id_token, accessToken].map(claimsOf);
    if (claims.includes(undefined)) return refused(REFUSED.token);
    if (claims.some((of) => of?.["https://api.openai.com/auth"]?.chatgpt_account_is_fedramp)) {
      return refused(REFUSED.workspace);
    }
    return { type: "chatgpt", accessToken, accountId: verdict.accountId };
  });

  const renewalDue = (
    { tried }: HomeRenewals,
    { accessToken, account, expiresAt }: State,
    rejected: string | undefined,
    now: number,
  ): "expiring" | "rejected" | undefined => {
    if (accessToken === undefined) return undefined;
    const last = tried?.account === account ? tried : undefined;
    if ((expiresAt ?? Infinity) - now <= RENEWAL_WINDOW_MS) {
      return now - (last?.at ?? -Infinity) >= RENEWAL_RETRY_MS ? "expiring" : undefined;
    }
    const retryAfter = last?.rejected?.renewed ? REJECTED_RENEWAL_RETRY_MS : RENEWAL_RETRY_MS;
    return accessToken === rejected && now - (last?.rejected?.at ?? -Infinity) >= retryAfter
      ? "rejected"
      : undefined;
  };

  /** The verdict as things stand; undefined when the host's Codex has to be asked first. */
  const settled = (
    renewals: HomeRenewals,
    state: State,
    { rejected, onlyRenew }: Asked,
    now: number,
  ) => {
    if (onlyRenew) {
      // Also a login that no VM may use.
      return renewalDue(renewals, state, undefined, now) === undefined
        ? refused(REFUSED.failed)
        : undefined;
    }
    if (held === undefined || held.of !== state.of || held.until <= now) return undefined;
    if (held.verdict.type === "signedOut" || held.verdict.type === "refused") {
      return held.text === state.text ? held.verdict : undefined;
    }
    return held.verdict.type === "chatgpt" &&
      renewalDue(renewals, state, rejected, now) !== undefined
      ? undefined
      : held.verdict;
  };
  /** For when the host's Codex gave no answer, which says nothing against the login. */
  const unconfirmed = (state: State, now: number): Verdict =>
    held !== undefined &&
    held.of === state.of &&
    held.verdict.type !== "signedOut" &&
    (held.verdict.type !== "refused" || held.text === state.text) &&
    now - held.at < VERDICT_MS.allowed + UNCONFIRMED_MS
      ? held.verdict
      : refused(REFUSED.failed);

  const ask = Effect.fn("CodexVmCredential.ask")(function* (renewals: HomeRenewals, asked: Asked) {
    // Another request may have asked while this one waited.
    const before = yield* read;
    const at = yield* Clock.currentTimeMillis;
    const known = settled(renewals, before, asked, at);
    if (known !== undefined) return yield* answer(known, before);
    if (closed) return refused(REFUSED.failed);
    const due = renewalDue(renewals, before, asked.rejected, at);
    const { account } = before;
    const last = renewals.tried?.account === account ? renewals.tried : undefined;
    if (due !== undefined) {
      const refusal = due === "rejected" ? { at, renewed: false } : last?.rejected;
      renewals.tried = { account, at, rejected: refusal };
    }
    // Told to renew a login that it renews by itself, Codex would do it twice.
    const renew = due !== undefined && (before.expiresAt ?? Infinity) - at > CODEX_RENEWS_MS;
    const answered = yield* input.askHost({ renew }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("The host's Codex could not be asked about its login for a VM", {
          error: error._tag,
        }).pipe(Effect.as(undefined)),
      ),
    );
    const after = yield* read;
    const now = yield* Clock.currentTimeMillis;
    if (due === "rejected" && after.accessToken !== before.accessToken) {
      renewals.tried = { account, at, rejected: { at, renewed: true } };
    }
    const { of, text } = after;
    if (answered === undefined) {
      const verdict = unconfirmed(after, now);
      const since = verdict.type === "refused" ? now : (held?.at ?? now);
      held = { of, text, verdict, at: since, until: now + VERDICT_MS.uncertain };
      return yield* answer(verdict, after);
    }
    const verdict = Option.match(decodeHostFacts(answered), {
      onNone: () => refused(REFUSED.failed),
      onSome: (facts) => judge(facts, after.login, input.environment),
    });
    const allowed = verdict.type === "chatgpt" || verdict.type === "openAiKey";
    const lasts = allowed
      ? VERDICT_MS.allowed
      : // Codex may have looked just before a sign-in.
        text !== before.text
        ? 0
        : verdict.type === "refused"
          ? VERDICT_MS.refused
          : VERDICT_MS.uncertain;
    held = { of, text, verdict, at: now, until: now + lasts };
    return yield* answer(verdict, after);
  });

  const get = Effect.fn("CodexVmCredential.get")(function* (
    asked: Asked,
  ): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    if (input.environment.CODEX_ACCESS_TOKEN?.trim()) return refused(REFUSED.environment);
    const renewals = yield* renewalsOf;
    const before = yield* read;
    if (!before.readable) return refused(REFUSED.unreadable);
    const known = settled(renewals, before, asked, yield* Clock.currentTimeMillis);
    if (known !== undefined) return yield* answer(known, before);
    // Without its folder there is no login, and Codex would not start.
    if (!(yield* fs.exists(input.home).pipe(Effect.orElseSucceed(() => false)))) {
      return undefined;
    }
    // In a fiber of its own, so that a guest which leaves or a turn that is stopped can't end it.
    const asking = yield* ask(renewals, asked).pipe(
      renewals.asking.withPermits(1),
      Effect.forkDetach,
    );
    const answered = yield* Fiber.join(asking).pipe(Effect.timeoutOption(WAIT_LIMIT));
    if (Option.isSome(answered)) return answered.value;
    const after = yield* read;
    return yield* answer(unconfirmed(after, yield* Clock.currentTimeMillis), after);
  });
  return {
    get: (asked: Pick<Asked, "rejected">) => get({ rejected: asked.rejected }),
    renewIfDue: Effect.asVoid(get({ onlyRenew: true })),
  };
});

/** The same with the Codex that the instance launches. */
export const makeCodexCliVmCredential = Effect.fn("makeCodexCliVmCredential")(function* (input: {
  readonly launch: Launch & { readonly environment: NodeJS.ProcessEnv };
  readonly home: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { get, renewIfDue } = yield* makeCodexVmCredential({
    environment: input.launch.environment,
    home: input.home,
    askHost: ({ renew }) =>
      askHostCodex(input.launch, { home: input.home, renew }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
  });
  const renewal = yield* HostLoginRenewal;
  if (renewal !== undefined) yield* Deferred.succeed(renewal, renewIfDue);
  return get;
});

/** The credential of a ChatGPT sign-in that T3 holds itself, whose source renews it. */
export const managedCodexVmCredential = (
  access: Effect.Effect<{ readonly accessToken: string }, ProviderSetupError>,
) =>
  access.pipe(
    Effect.map(({ accessToken }) => ({ type: "openAiSharing", accessToken }) as const),
    Effect.catch(({ detail }) => Effect.succeed(refused(detail))),
  );
