import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthMethod, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Claude Code reads a token from `claude setup-token` here, ahead of its stored login. */
export const CLAUDE_OAUTH_TOKEN_VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN";
const TOKEN_METHOD_ID = "setupToken";

/**
 * Browser sign-in runs the unmodified `claude auth login` and only passes the one-time code from
 * claude.ai to its stdin. T3 Code never reads or stores that login: success is the CLI's exit code
 * plus `claude auth status`. The long-lived token is the one Claude credential T3 Code stores, as a
 * sensitive variable of the provider instance.
 */
const CLAUDE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Use a Claude Pro, Max, Team, or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Use API usage billing from an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Use your organization's SSO.",
    type: "agent",
  },
  {
    id: TOKEN_METHOD_ID,
    name: "Long-lived token",
    description:
      "Run claude setup-token in a terminal on any computer, then paste the token it prints.",
    type: "credentials",
  },
];

const STATUS_TIMEOUT = "30 seconds";
const OPENED_URL_FALLBACK_GRACE = "1 second";
const REBUILD_TIMEOUT = "30 seconds";
const SETUP_TOKEN = /^sk-ant-oat[\w-]{1,1000}$/u;
// Tokens are about 108 characters, so the first line of one wrapped at 80 columns is refused.
const MIN_TOKEN_LENGTH = 90;
/** Claude Code prefers these to its OAuth token. */
const KEY_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const INHERITED_TOKEN = `Claude uses the ${CLAUDE_OAUTH_TOKEN_VARIABLE} that T3 Code was started with, which T3 Code can't remove.`;
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;
// Strips CSI and OSC terminal escape sequences before scanning printed CLI output for sign-in links.
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu;
const HTTPS_TOKEN = /https:\/\/\S+/gu;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)>\]"']+$/u;

const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

/** A sign-in page link the CLI printed or opened; anything else is ignored. */
export function claudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    SIGN_IN_HOSTS.test(url.hostname)
    ? text
    : undefined;
}

/** Extracts the first valid Claude sign-in URL from CLI output (stripping ANSI escapes). */
export function extractClaudeSignInUrl(text: string): string | undefined {
  for (const match of text.replace(ANSI_ESCAPE, "").matchAll(HTTPS_TOKEN)) {
    const valid = claudeSignInUrl(match[0].replace(TRAILING_URL_PUNCTUATION, ""));
    if (valid !== undefined) return valid;
  }
  return undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when the sign-in URL redirects back to a local listener instead of showing a code to paste. */
export function claudeSignInUsesLoopbackCallback(value: string): boolean {
  const redirect = URL.parse(value)?.searchParams.get("redirect_uri");
  const parsed = redirect ? URL.parse(redirect) : null;
  return (
    parsed !== null &&
    parsed.protocol === "http:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port !== "0" &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase().replace(/\.$/u, ""))
  );
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export const makeClaudeAuth = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that share one Claude config directory share one sign-in. */
  readonly credentialKey: string;
  readonly binaryPath: string;
  /** The instance's Claude environment, including CLAUDE_CONFIG_DIR when it has its own home. */
  readonly environment: NodeJS.ProcessEnv;
  /** The `CLAUDE_CODE_OAUTH_TOKEN` saved on this instance. It wins over the stored login, not over an API key. */
  readonly savedToken: string | undefined;
  /** The server's own environment has a token, which this instance uses when it saves none. */
  readonly inheritsToken: boolean;
  /**
   * Saves or removes the instance's token. A change rebuilds the instance, which stops its sessions
   * and closes this controller's scope.
   */
  readonly saveToken: (token: string | null) => Effect.Effect<void, ServerSettingsError>;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const { savedToken } = options;
  const keyInEffect = KEY_VARIABLES.find((name) => options.environment[name]?.trim());
  const tokenInEffect = Boolean(options.environment[CLAUDE_OAUTH_TOKEN_VARIABLE]?.trim());

  // Uninterruptible: the rebuild this causes interrupts the flow that runs it. No cause is kept,
  // since a settings error can quote the value it rejected.
  const saveToken = (operation: string, token: string | null) =>
    options.saveToken(token).pipe(
      Effect.mapError((error) =>
        failure(
          operation,
          error.operation === "write-managed-setting"
            ? error.message
            : token === null
              ? "Could not remove the saved Claude token. Try again."
              : "Could not save the Claude token. Try again.",
        ),
      ),
      Effect.uninterruptible,
    );

  const signInWithToken = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const submitted = yield* Deferred.make<string>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: TOKEN_METHOD_ID,
        fields: [{ name: "token", label: "Token from claude setup-token", secret: true }],
      },
      (response) => {
        if (response.type !== "credentials") return Effect.void;
        // Terminals wrap the token, so a copied one can contain line breaks and spaces.
        const token = response.values.token?.replace(/\s+/gu, "") ?? "";
        if (!SETUP_TOKEN.test(token)) {
          return Effect.fail(
            failure(
              "respond",
              "That is not a token from claude setup-token. Paste only the token, which starts with sk-ant-oat.",
            ),
          );
        }
        if (token.length < MIN_TOKEN_LENGTH) {
          return Effect.fail(
            failure(
              "respond",
              "The token looks incomplete. Copy all of it, including any part on the next line.",
            ),
          );
        }
        return Deferred.succeed(submitted, token).pipe(Effect.asVoid);
      },
    );
    const token = yield* Deferred.await(submitted);
    yield* context.verifying;
    // Saving the same token changes nothing, so no rebuild would follow.
    if (token === savedToken) return yield* options.onChanged;
    yield* saveToken("start", token);
    // The rebuild ends this flow here, so clients go from "verifying" to the rebuilt instance.
    yield* Effect.sleep(REBUILD_TIMEOUT);
    return yield* failure(
      "start",
      "The token was saved, but Claude did not restart with it. Restart T3 Code.",
    );
  });

  const spawnClaude = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) {
    const command = yield* resolveSpawnCommand(options.binaryPath, args, { env });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd,
        // Closing the scope (cancel, timeout, shutdown) stops the CLI's whole process group.
        forceKillAfter: "3 seconds",
      }),
    );
  });

  /** Runs a short `claude auth` command to the end and returns its exit code and stdout. */
  const runAuthCommand = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    return yield* Effect.gen(function* () {
      const child = yield* spawnClaude(args, options.environment, home);
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout: stdout.text };
    }).pipe(Effect.scoped, Effect.timeoutOption(STATUS_TIMEOUT), Effect.map(Option.getOrUndefined));
  });

  const isSignedIn = runAuthCommand(["auth", "status", "--json"]).pipe(
    Effect.map(
      (result) =>
        result !== undefined &&
        result.exitCode === 0 &&
        Option.exists(decodeAuthStatus(result.stdout), (status) => status.loggedIn),
    ),
    Effect.orElseSucceed(() => false),
  );

  const authenticate = Effect.fn("ClaudeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (methodId === TOKEN_METHOD_ID) return yield* signInWithToken(context);
    // "server": the client's browser runs on this machine, so the CLI's localhost callback works.
    // Anything else gets claude.ai's code page, and the client pastes the code back.
    const sameMachine = context.callbackMode === "server";
    // A helper stands in for the browser and records the link the CLI wanted to open, so no
    // browser ever opens on this machine. Windows has no portable helper, so it always gets the
    // pasted-code flow; a CLI that ignores BROWSER=true there opens the browser as it did before.
    const capturesBrowser = platform !== "win32";
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-claude-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Claude Code sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const env: NodeJS.ProcessEnv = { ...options.environment };
    const openedUrl = yield* Deferred.make<string>();
    const readCaptured = fileSystem.readFileString(capturedPath).pipe(
      Effect.map((text) =>
        text
          .split(/\r?\n/u)
          .map(claudeSignInUrl)
          .find((u) => u !== undefined),
      ),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) =>
        url === undefined ? Effect.void : Deferred.succeed(openedUrl, url).pipe(Effect.asVoid),
      ),
    );
    // Cleared when the folder watch fails, so the flow uses the link the CLI prints.
    let capturing = capturesBrowser;
    if (capturesBrowser) {
      const helper = path.join(directory, "browser");
      const partial = path.join(directory, "url.partial");
      yield* fileSystem
        .writeFileString(
          helper,
          `#!/bin/sh\nprintf '%s\\n' "$@" > ${quoteShellArgument(partial)} && mv ${quoteShellArgument(partial)} ${quoteShellArgument(capturedPath)}\n`,
          { mode: 0o700 },
        )
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Claude Code sign-in.", cause),
          ),
        );
      env.BROWSER = helper;
      const watching = yield* Deferred.make<void>();
      const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
      yield* fileSystem.watch(directory, { onReady: markWatching }).pipe(
        Stream.runForEach(() => readCaptured),
        Effect.catch(() =>
          Effect.sync(() => {
            capturing = false;
          }),
        ),
        Effect.ensuring(Effect.sync(markWatching)),
        Effect.forkScoped,
      );
      yield* Deferred.await(watching);
    } else {
      // The CLI reads BROWSER=true as "no browser" and only prints its link.
      env.BROWSER = "true";
    }

    // Set once the CLI runs: it can save an account even when the flow is cancelled.
    let changePending = false;
    const reportChange = Effect.suspend(() => {
      if (!changePending) return Effect.void;
      changePending = false;
      return options.onChanged;
    });
    // Added before the spawn, so closing the scope stops the CLI first.
    yield* Effect.addFinalizer(() => reportChange);
    const child = yield* spawnClaude(["auth", "login", `--${methodId}`], env, directory).pipe(
      Effect.mapError((cause) => failure("start", "Could not start Claude Code sign-in.", cause)),
    );
    changePending = true;
    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Claude Code sign-in stopped unexpectedly.", cause),
      ),
      Effect.forkScoped,
    );
    const stdin = yield* Queue.unbounded<string>();
    yield* Stream.fromQueue(stdin).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    const printedUrl = yield* Deferred.make<string>();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = extractClaudeSignInUrl(line);
        return url === undefined
          ? Effect.void
          : Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Claude Code stopped before it showed a sign-in link.")),
      ),
    );
    const useOpenedUrl = sameMachine && capturing;
    // If Claude skips $BROWSER in server mode (e.g. headless/SSH), fall back to the printed link.
    const [url, fromOpenedBrowser] = yield* Effect.raceFirst(
      useOpenedUrl
        ? Effect.raceFirst(
            Deferred.await(openedUrl).pipe(
              Effect.map((u): readonly [string, boolean] => [u, true]),
            ),
            Deferred.await(printedUrl).pipe(
              Effect.flatMap((u) =>
                Effect.sleep(OPENED_URL_FALLBACK_GRACE).pipe(
                  Effect.andThen(readCaptured),
                  Effect.andThen(Deferred.poll(openedUrl)),
                  Effect.flatMap((opt) =>
                    Option.isSome(opt)
                      ? opt.value.pipe(
                          Effect.map((opened): readonly [string, boolean] => [opened, true]),
                        )
                      : Effect.succeed<readonly [string, boolean]>([u, false]),
                  ),
                ),
              ),
            ),
          )
        : Deferred.await(printedUrl).pipe(
            Effect.map((u): readonly [string, boolean] => [u, false]),
          ),
      stoppedEarly,
    );
    const acceptsCodeCallback = !fromOpenedBrowser || !claudeSignInUsesLoopbackCallback(url);
    let submitted = false;
    yield* context.setInteraction(
      {
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        // A localhost redirect completes automatically; claude.ai's code page shows a code to paste back.
        acceptsCallback: acceptsCodeCallback,
        callbackKind: "code",
      },
      undefined,
      acceptsCodeCallback
        ? // Untraced, and never logged: the argument is the one-time code.
          Effect.fnUntraced(function* (pasted: string) {
            const code = pasted.trim();
            if (submitted) {
              return yield* failure(
                "complete",
                "A code was already sent. Start sign-in again to retry.",
              );
            }
            if (code.length === 0 || code.length > MAX_CODE_LENGTH || /\s/u.test(code)) {
              return yield* failure(
                "complete",
                "Paste the code that claude.ai shows, then try again.",
              );
            }
            submitted = true;
            yield* Queue.offer(stdin, `${code}\n`);
            yield* context.verifying;
          })
        : undefined,
    );

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    // The CLI may have changed the sign-in even when a check below fails.
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Claude Code could not finish sign-in. Start sign-in again.");
    }
    if (!(yield* isSignedIn)) {
      return yield* failure(
        "start",
        "Claude Code did not report a signed-in account. Start sign-in again.",
      );
    }
  });

  const cliLogout = runAuthCommand(["auth", "logout"]).pipe(
    Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
    Effect.filterOrFail(
      (result) => result?.exitCode === 0,
      () => failure("logout", "Could not sign out of Claude Code."),
    ),
  );
  const logout = Effect.gen(function* () {
    if (savedToken === undefined) {
      yield* cliLogout.pipe(Effect.ensuring(options.onChanged));
    } else {
      // The token goes last, and even when the CLI fails: its removal rebuilds the instance, whose
      // first check must not still find the CLI's login.
      const signedOut = yield* Effect.isSuccess(cliLogout);
      yield* saveToken("logout", null);
      if (!signedOut) {
        return yield* failure(
          "logout",
          "The saved token was removed, but Claude Code could not sign out, so its own login may remain. Try again.",
        );
      }
      if (options.inheritsToken) {
        return yield* failure(
          "logout",
          `The saved token was removed, but ${INHERITED_TOKEN} Unset it and restart T3 Code to sign out.`,
        );
      }
    }
    return "Signed out of Claude Code.";
  });

  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed(CLAUDE_AUTH_METHODS),
    // A token belongs to this instance alone, and saving it rebuilds the instance.
    keepsSessionsMethodId: TOKEN_METHOD_ID,
    defaultMethodId: "claudeai",
    signedIn: tokenInEffect,
    authenticate,
    logout,
  });
  const withTokenRules: ProviderAuthController = {
    ...controller,
    // These checks run before the flow, which stops sessions first.
    start: (owner, stopSessions, methodId, returnUrl, callbackMode) => {
      if (methodId === TOKEN_METHOD_ID) {
        if (keyInEffect !== undefined) {
          return Effect.fail(
            failure(
              "start",
              `Claude uses ${keyInEffect} instead of a long-lived token. Remove it from this provider's variables first. If T3 Code was started with it, unset it there and restart T3 Code.`,
            ),
          );
        }
      } else if (tokenInEffect) {
        return Effect.fail(
          failure(
            "start",
            savedToken === undefined
              ? `${INHERITED_TOKEN} It would override this sign-in. Choose Long-lived token to use another account, or unset it and restart T3 Code.`
              : "Claude uses the long-lived token saved for this provider, which would override this sign-in. Sign out first, or choose Long-lived token to paste a new one.",
          ),
        );
      }
      return controller.start(owner, stopSessions, methodId, returnUrl, callbackMode);
    },
    logout: (stopSessions) =>
      savedToken === undefined && options.inheritsToken && tokenInEffect
        ? Effect.fail(
            failure("logout", `${INHERITED_TOKEN} Unset it and restart T3 Code to sign out.`),
          )
        : controller.logout(stopSessions),
  };
  return withTokenRules;
});
