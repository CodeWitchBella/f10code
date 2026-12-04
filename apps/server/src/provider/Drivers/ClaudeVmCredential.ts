import type { ResolvedProviderInstanceEnvironment } from "@t3tools/contracts";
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

/**
 * The credential a VM thread's proxy injects for a Claude instance: the instance's own env token or
 * API key, else its stored login, which only the host CLI refreshes. T3 never spends the refresh
 * token itself: the CLI rotates it, and a second spender makes the CLI wipe the user's login.
 */
export const makeClaudeVmCredential = Effect.fn("makeClaudeVmCredential")(function* (input: {
  /** Registry-resolved instance env; never the server's own env. */
  readonly instanceEnvironment: ResolvedProviderInstanceEnvironment;
  /** The instance snapshot's auth type: what the host CLI really authenticates with. */
  readonly probedAuthType: Effect.Effect<string | undefined>;
  /** The instance's `ANTHROPIC_BASE_URL` is not Anthropic's API. */
  readonly customEndpoint: boolean;
  readonly credentialsFile: string;
  /** Runs the instance's CLI so it refreshes its stored login under its own lock. */
  readonly refreshLogin: Effect.Effect<void>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const refreshing = yield* Semaphore.make(1);

  const fromEnvironment = (name: string) => {
    const value = input.instanceEnvironment.find((variable) => variable.name === name)?.value;
    return value?.trim() || undefined;
  };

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

  return Effect.fn("ClaudeVmCredential.get")(function* ({
    refresh,
  }: {
    readonly refresh: boolean;
  }): Effect.fn.Return<ProviderVmApiCredential | undefined> {
    const authType = yield* input.probedAuthType;
    // The proxy only talks to Anthropic's API; a gateway's or cloud's credential must not go there.
    if (input.customEndpoint || authType === "customEndpoint" || authType === "bedrock") {
      return undefined;
    }
    const apiKey = fromEnvironment("ANTHROPIC_API_KEY");
    const token = fromEnvironment("CLAUDE_CODE_OAUTH_TOKEN");
    if (apiKey !== undefined && (token === undefined || authType === "apiKey")) {
      return { type: "apiKey", apiKey };
    }
    if (token !== undefined) return { type: "oauth", accessToken: token };
    const login = yield* storedLogin(refresh);
    if (login === undefined || (yield* expiresWithin(login, 0))) return undefined;
    return { type: "oauth", accessToken: login.accessToken };
  });
});
