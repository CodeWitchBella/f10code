import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  claudeSignInUrl,
  claudeSignInUsesLoopbackCallback,
  extractClaudeSignInUrl,
  makeClaudeAuth,
} from "./ClaudeAuth.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const owner = "session-1";
const TOKEN = `sk-ant-oat01-${"test_token-".repeat(8)}0123456`;
const PRINTED_URL = "https://claude.ai/oauth/authorize?abc123";
const OPENED_URL =
  "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A40123%2Fcallback&state=s";
const OPENED_CODE_URL =
  "https://claude.ai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&state=s";

// Mirrors `claude auth` 2.1.337 over pipes: a link, a prompt, then the code on stdin.
// In "browser" mode it opens $BROWSER and waits for the localhost callback, a FIFO here.
const fakeClaude = (
  dir: string,
  options: {
    readonly openedUrl?: string;
    readonly skipBrowser?: boolean;
    readonly browserFlags?: string;
    readonly printedLine?: string;
  } = {},
) => `#!/bin/sh
dir='${dir}'
case "$1 $2" in
"auth login")
  echo "$3" > "$dir/method"
  echo $$ > "$dir/pid"
  echo "Opening browser to sign in…"
  ${options.skipBrowser ? ":" : `if [ -n "$BROWSER" ] && [ "$BROWSER" != true ]; then "$BROWSER" ${options.browserFlags ?? ""} '${options.openedUrl ?? OPENED_URL}'; fi`}
  echo "If the browser didn't open, visit:"
  printf '%s\\n' '${options.printedLine ?? PRINTED_URL}'
  printf 'Paste code here if prompted > '
  if [ -e "$dir/callback" ]; then
    read -r done < "$dir/callback"
  else
    IFS= read -r code || { echo "Input ended before a code was pasted."; exit 1; }
    printf '%s' "$code" > "$dir/received"
    [ "$code" = good-code ] || exit 1
  fi
  touch "$dir/signed-in"
  echo "Login successful."
  ;;
"auth status")
  if [ -e "$dir/signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
  echo '{"loggedIn":false,"authMethod":"none"}'; exit 1
  ;;
"auth logout") rm -f "$dir/signed-in" ;;
esac
`;

const makeHarness = Effect.fn("ClaudeAuth.test.makeHarness")(function* (
  options: {
    readonly statusSaysSignedOut?: boolean;
    readonly savedToken?: string;
    readonly inheritedToken?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly openedUrl?: string;
    readonly skipBrowser?: boolean;
    readonly browserFlags?: string;
    readonly printedLine?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
  const binaryPath = `${dir}/claude`;
  const script = fakeClaude(dir, options);
  yield* fs.writeFileString(
    binaryPath,
    options.statusSaysSignedOut ? script.replace('touch "$dir/signed-in"', ":") : script,
    { mode: 0o755 },
  );
  let changes = 0;
  const token = options.savedToken ?? options.inheritedToken;
  const tokenSaves: Array<string | null> = [];
  const controller = yield* makeClaudeAuth({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    credentialKey: `claude:home:${dir}`,
    binaryPath,
    environment: {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      ...(token === undefined ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token }),
      ...options.environment,
    },
    savedToken: options.savedToken,
    inheritsToken: options.inheritedToken !== undefined,
    saveToken: (next) =>
      Effect.sync(() => {
        tokenSaves.push(next);
      }),
    // Asynchronous like a real re-probe, so it never finishes a flow inside the response to it.
    onChanged: Effect.yieldNow.pipe(
      Effect.andThen(
        Effect.sync(() => {
          changes++;
        }),
      ),
    ),
  }).pipe(Effect.provideService(HostProcess.HomeDirectory, dir));
  const waitFor = (predicate: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(owner)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  const finished = waitFor(
    (state) =>
      state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
  );
  const waiting = waitFor((state) => state.phase === "waiting");
  return { fs, dir, controller, waiting, finished, changes: () => changes, tokenSaves };
});

// The fixtures are /bin/sh scripts.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude Code sign-in", () => {
  it.live("passes the pasted code to the CLI and checks auth status", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "console", undefined, "client");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: PRINTED_URL,
        acceptsCallback: true,
        callbackKind: "code",
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: " good-code " });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--console");
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("finishes through the localhost callback when the browser runs on this machine", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, dir, controller, waiting, finished } = yield* makeHarness();
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${dir}/callback`]));
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, { url: OPENED_URL, acceptsCallback: false });
      // The browser follows the link and claude.ai redirects to the CLI's own listener.
      yield* fs.writeFileString(`${dir}/callback`, "done\n");
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--claudeai");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.each([
    {
      label: "opened URL uses a code callback (with $BROWSER flags)",
      options: { openedUrl: OPENED_CODE_URL, browserFlags: "--new-tab" },
      expectedUrl: OPENED_CODE_URL,
    },
    {
      label: "CLI skips $BROWSER and prints an ANSI-wrapped link",
      options: { skipBrowser: true, printedLine: `\u001b[36mVisit: ${PRINTED_URL}\u001b[0m` },
      expectedUrl: PRINTED_URL,
    },
  ])("accepts a pasted auth code in server mode when $label", ({ options, expectedUrl }) =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished } = yield* makeHarness(options);
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: expectedUrl,
        acceptsCallback: true,
        callbackKind: "code",
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails without echoing a rejected code", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const malformed = yield* Effect.flip(
        controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret code-123" }),
      );
      assert.notInclude(malformed.detail, "secret");
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret-code-123" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.notInclude(JSON.stringify(done), "secret-code-123");
      // The CLI ran to the end, so the provider re-probes even though sign-in failed.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails when the CLI exits 0 but auth status is signed out", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished } = yield* makeHarness({ statusSaysSignedOut: true });
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.include(done.message, "did not report a signed-in account");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the CLI", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const pid = Number((yield* fs.readFileString(`${dir}/pid`)).trim());
      assert.strictEqual((yield* controller.cancel(owner, prompt.flowId!)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
      // The stopped CLI may have saved an account, so the provider re-probes.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("logout runs the CLI's own logout", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, changes } = yield* makeHarness();
      yield* fs.writeFileString(`${dir}/signed-in`, "");
      const state = yield* controller.logout(Effect.void);
      assert.strictEqual(state.message, "Signed out of Claude Code.");
      assert.isFalse(yield* fs.exists(`${dir}/signed-in`));
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("a token prompt keeps sessions until a token is saved, and logout still stops them", () =>
    Effect.gen(function* () {
      const { controller, waiting } = yield* makeHarness({ savedToken: TOKEN });
      const stopSessions = Effect.die("Opening a token prompt must not stop sessions.");
      let closed = 0;
      const openSession = controller.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed++;
          }),
        ),
      );
      yield* openSession;
      yield* controller.start(owner, stopSessions, "setupToken");
      const prompt = yield* waiting;
      assert.strictEqual(closed, 0);
      assert.isFalse(yield* controller.isChangingCredentials!);
      yield* openSession;
      yield* controller.cancel(owner, prompt.flowId!);
      assert.strictEqual(closed, 0);

      // An instance on the same config directory may change the shared login meanwhile.
      yield* controller.start(owner, stopSessions, "setupToken");
      yield* waiting;
      yield* controller.invalidate!;
      assert.strictEqual(closed, 2);
      assert.strictEqual((yield* waiting).phase, "waiting");

      yield* openSession;
      yield* controller.logout(
        Effect.gen(function* () {
          assert.isTrue(yield* controller.isChangingCredentials!);
        }),
      );
      assert.strictEqual(closed, 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("refuses a malformed long-lived token without echoing it, then takes a good one", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished, tokenSaves, changes } = yield* makeHarness({
        savedToken: TOKEN,
      });
      const stopSessions = Effect.die("Pasting a token must not stop other instances' sessions.");
      yield* controller.start(owner, stopSessions, "setupToken");
      const prompt = yield* waiting;
      const paste = (token: string) =>
        controller.respond!(owner, {
          instanceId: prompt.instanceId,
          flowId: prompt.flowId!,
          interactionId: prompt.interaction!.id,
          response: { type: "credentials", values: { token } },
        });
      for (const token of [
        "",
        "sk-ant-api03-secretsecretsecret",
        `sk-ant-oat01-${"secret".repeat(500)}`,
        `sk-ant-oat01-${"secret".repeat(16)}\n\nStore this token securely. You won't see it again.`,
      ]) {
        const refused = yield* Effect.flip(paste(token));
        assert.include(refused.detail, "claude setup-token");
        assert.notInclude(JSON.stringify(refused), "secret");
      }
      const firstLine = `sk-ant-oat01-${"secret".repeat(12)}`.slice(0, 80);
      const partial = yield* Effect.flip(paste(firstLine));
      assert.include(partial.detail, "looks incomplete");
      assert.notInclude(JSON.stringify(partial), "secret");
      // The token already saved rebuilds nothing, so the flow finishes by itself.
      yield* paste(`  ${TOKEN.slice(0, 80)}\r\n  ${TOKEN.slice(80)}\n`);
      const done = yield* finished;
      assert.strictEqual(done.phase, "succeeded");
      assert.notInclude(JSON.stringify(done), TOKEN);
      assert.deepEqual(tokenSaves, []);
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("refuses a browser sign-in that a token would override, before stopping sessions", () =>
    Effect.gen(function* () {
      const stopSessions = Effect.die("A refused sign-in must not stop sessions.");
      const saved = yield* makeHarness({ savedToken: TOKEN });
      const inherited = yield* makeHarness({ inheritedToken: TOKEN });
      for (const methodId of [undefined, "claudeai", "console", "sso"]) {
        for (const { controller } of [saved, inherited]) {
          const refused = yield* Effect.flip(controller.start(owner, stopSessions, methodId));
          assert.include(refused.detail, "override this sign-in");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("logout removes only a token saved for the instance", () =>
    Effect.gen(function* () {
      const saved = yield* makeHarness({ savedToken: TOKEN });
      yield* saved.fs.writeFileString(`${saved.dir}/signed-in`, "");
      yield* saved.controller.logout(Effect.void);
      assert.deepEqual(saved.tokenSaves, [null]);
      assert.isFalse(yield* saved.fs.exists(`${saved.dir}/signed-in`));

      const inherited = yield* makeHarness({ inheritedToken: TOKEN });
      const refused = yield* Effect.flip(inherited.controller.logout(Effect.void));
      assert.include(refused.detail, "T3 Code can't remove");
      assert.deepEqual(inherited.tokenSaves, []);

      const both = yield* makeHarness({ savedToken: TOKEN, inheritedToken: TOKEN });
      const still = yield* Effect.flip(both.controller.logout(Effect.void));
      assert.include(still.detail, "The saved token was removed, but");
      assert.deepEqual(both.tokenSaves, [null]);

      const broken = yield* makeHarness({ savedToken: TOKEN });
      yield* broken.fs.writeFileString(`${broken.dir}/claude`, "#!/bin/sh\nexit 1\n");
      const partial = yield* Effect.flip(broken.controller.logout(Effect.void));
      assert.include(partial.detail, "its own login may remain");
      assert.deepEqual(broken.tokenSaves, [null]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("refuses a token that a key would override", () =>
    Effect.gen(function* () {
      const withKey = yield* makeHarness({ environment: { ANTHROPIC_API_KEY: "sk-key" } });
      const refused = yield* Effect.flip(
        withKey.controller.start(owner, Effect.void, "setupToken"),
      );
      assert.include(refused.detail, "ANTHROPIC_API_KEY");
      assert.notInclude(JSON.stringify(refused), "sk-key");
      const emptyKey = yield* makeHarness({ environment: { ANTHROPIC_API_KEY: "" } });
      yield* emptyKey.controller.start(owner, Effect.void, "setupToken");
      assert.strictEqual((yield* emptyKey.waiting).phase, "waiting");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("accepts only Anthropic sign-in links", () => {
    assert.strictEqual(claudeSignInUrl(PRINTED_URL), PRINTED_URL);
    assert.strictEqual(claudeSignInUrl(OPENED_URL), OPENED_URL);
    for (const url of [
      "http://claude.ai/oauth/authorize",
      "https://claude.ai.evil.test/oauth",
      "https://user:pass@claude.ai/oauth",
      "javascript:alert(1)",
    ]) {
      assert.isUndefined(claudeSignInUrl(url));
    }
  });

  it("detects whether a Claude sign-in URL uses a loopback callback or a code page", () => {
    const withRedirect = (uri: string) =>
      `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent(uri)}`;
    assert.isTrue(claudeSignInUsesLoopbackCallback(OPENED_URL));
    for (const uri of [
      "http://127.0.0.1:54321/cb",
      "http://[::1]:54321/cb",
      "http://localhost.:54321/cb",
    ]) {
      assert.isTrue(claudeSignInUsesLoopbackCallback(withRedirect(uri)));
    }
    for (const uri of [
      "https://console.anthropic.com/oauth/code/callback",
      "https://platform.claude.com/oauth/code/callback",
      "https://localhost:40123/callback",
      "http://localhost:0/callback",
      "http://user:pass@localhost:40123/callback",
      "http://localhost.evil.test:40123/callback",
    ]) {
      assert.isFalse(claudeSignInUsesLoopbackCallback(withRedirect(uri)));
    }
    assert.isFalse(claudeSignInUsesLoopbackCallback(PRINTED_URL));
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b[4mOpen (${PRINTED_URL}).\u001b[0m`),
      PRINTED_URL,
    );
  });
});
