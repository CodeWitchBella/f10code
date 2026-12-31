import type { ProviderVmApiCredential } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// The CLI refreshes a stored login 5 minutes before it expires; asking it a minute later means it acts.
const REFRESH_WINDOW_MS = 4 * 60_000;

const StoredLogin = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.optional(
      Schema.Struct({
        accessToken: Schema.optional(Schema.String),
        expiresAt: Schema.optional(Schema.Number),
      }),
    ),
  }),
);
const decodeStoredLogin = Schema.decodeUnknownOption(StoredLogin);

interface Login {
  readonly accessToken: string;
  readonly expiresAt: number | undefined;
}

type ClaudeVmCredentialSource = "apiKey" | "oauthToken" | "storedLogin";

const environmentValue = (
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined => environment[name]?.trim() || undefined;

/**
 * What a VM thread's proxy authenticates with: whatever the instance's host CLI would use, read
 * from its environment, as the probe reports it. `undefined` when the proxy can't serve it.
 */
export function claudeVmCredentialSource(input: {
  /** The environment the instance's host CLI runs with. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The instance snapshot's auth type: what the host CLI really authenticates with. */
  readonly authType: string | undefined;
  /** The instance's `ANTHROPIC_BASE_URL` is not Anthropic's API. */
  readonly customEndpoint: boolean;
}): ClaudeVmCredentialSource | undefined {
  // The proxy only talks to Anthropic's API; a gateway's or cloud's credential must not go there.
  if (input.customEndpoint || input.authType === "customEndpoint" || input.authType === "bedrock") {
    return undefined;
  }
  const apiKey = environmentValue(input.environment, "ANTHROPIC_API_KEY") !== undefined;
  const token = environmentValue(input.environment, "CLAUDE_CODE_OAUTH_TOKEN") !== undefined;
  if (apiKey && (!token || input.authType === "apiKey")) return "apiKey";
  if (token) return "oauthToken";
  // A key the proxy can't read: an `apiKeyHelper` or `ANTHROPIC_AUTH_TOKEN`.
  if (input.authType === "apiKey") return undefined;
  return "storedLogin";
}

/**
 * The credential a VM thread's proxy injects for a Claude instance, and the placeholder kind its
 * guest CLI holds, from one decision. A stored login is refreshed only by the host CLI. T3 never
 * spends the refresh token itself: the CLI rotates it, and a second spender makes the CLI wipe the
 * user's login.
 */
export const makeClaudeVmCredential = Effect.fn("makeClaudeVmCredential")(function* (input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly probedAuthType: Effect.Effect<string | undefined>;
  readonly customEndpoint: boolean;
  readonly credentialsFile: string;
  /** Runs the instance's CLI so it refreshes its stored login under its own lock. */
  readonly refreshLogin: Effect.Effect<void>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const refreshing = yield* Semaphore.make(1);

  const source = input.probedAuthType.pipe(
    Effect.map((authType) =>
      claudeVmCredentialSource({
        environment: input.environment,
        authType,
        customEndpoint: input.customEndpoint,
      }),
    ),
  );

  const readLogin = fs.readFileString(input.credentialsFile).pipe(
    Effect.map((text) =>
      decodeStoredLogin(text).pipe(
        Option.flatMap(({ claudeAiOauth }) =>
          claudeAiOauth?.accessToken
            ? Option.some<Login>({
                accessToken: claudeAiOauth.accessToken,
                expiresAt: claudeAiOauth.expiresAt,
              })
            : Option.none(),
        ),
        Option.getOrUndefined,
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );

  const expiresWithin = (login: Login, window: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => login.expiresAt !== undefined && login.expiresAt - now <= window),
    );

  const storedLogin = Effect.fn("ClaudeVmCredential.storedLogin")(function* (refresh: boolean) {
    const before = yield* readLogin;
    if (before === undefined) return undefined;
    if (!refresh && !(yield* expiresWithin(before, REFRESH_WINDOW_MS))) return before;
    return yield* refreshing.withPermits(1)(
      Effect.gen(function* () {
        // Another request may have refreshed while this one waited.
        const current = yield* readLogin;
        if (current === undefined) return undefined;
        const renewed = refresh
          ? current.accessToken !== before.accessToken
          : !(yield* expiresWithin(current, REFRESH_WINDOW_MS));
        if (renewed) return current;
        yield* input.refreshLogin;
        return yield* readLogin;
      }),
    );
  });

  const get = Effect.fn("ClaudeVmCredential.get")(function* ({
    refresh,
  }: {
    readonly refresh: boolean;
  }): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    switch (yield* source) {
      case undefined:
        return undefined;
      case "apiKey":
        return {
          type: "apiKey",
          apiKey: environmentValue(input.environment, "ANTHROPIC_API_KEY")!,
        };
      case "oauthToken":
        return {
          type: "oauth",
          accessToken: environmentValue(input.environment, "CLAUDE_CODE_OAUTH_TOKEN")!,
        };
      case "storedLogin": {
        const login = yield* storedLogin(refresh);
        if (login === undefined || (yield* expiresWithin(login, 0))) return undefined;
        return { type: "oauth", accessToken: login.accessToken };
      }
    }
  });

  const guestAuth: Effect.Effect<Extract<ProviderVmApiCredential["type"], "oauth" | "apiKey">> =
    source.pipe(Effect.map((current) => (current === "apiKey" ? "apiKey" : "oauth")));
  return { get, guestAuth };
});
