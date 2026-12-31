import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { makeCodexVmCredential, MayRenewHostLogin } from "./CodexVmCredential.ts";
import { makeHostCodexSpawner } from "./CodexVmHost.ts";

const MINUTE = 60_000;
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const token = (name: string, expiresAt: number, fedramp?: boolean) =>
  `e30.${Base64Url.encode(
    toJson({
      exp: expiresAt / 1000,
      "https://api.openai.com/auth": { chatgpt_account_is_fedramp: fedramp },
    }),
  )}.${name}`;
const chatGptLogin = (accessToken: string, accountId = "account", idToken = accessToken) =>
  toJson({
    auth_mode: "chatgpt",
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: "never-read",
      account_id: accountId,
    },
  });

const routing = (accountId = "account") => ({
  chatgptAccountId: accountId,
  backendOrigin: "https://chatgpt.com",
  accountRoutingOverride: "NO_CONSTRAINT",
});
const facts = (input: {
  readonly account?: string;
  readonly routing?: Partial<ReturnType<typeof routing>>;
  readonly config?: object;
  readonly layer?: string;
  readonly requirements?: unknown;
}) => ({
  account: {
    account: input.account === undefined ? null : { type: input.account },
    workspaceRouting: input.account === "chatgpt" ? { ...routing(), ...input.routing } : null,
  },
  config: { config: input.config ?? {}, layers: [{ name: { type: input.layer ?? "user" } }] },
  requirements: { requirements: input.requirements ?? null },
});

const setup = Effect.fn(function* (
  askHost: (options: {
    readonly renew: boolean;
    readonly saveLogin: (text: string) => Effect.Effect<void>;
  }) => Effect.Effect<unknown, { readonly _tag: string }>,
  environment: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-vm-credential-" });
  const file = path.join(home, "auth.json");
  const saveLogin = (text: string) => fs.writeFileString(file, text).pipe(Effect.orDie);
  const asked: Array<boolean> = [];
  const instance = (of: string) =>
    makeCodexVmCredential({
      environment,
      home: of,
      askHost: ({ renew }) => {
        asked.push(renew);
        return askHost({ renew, saveLogin });
      },
    });
  const { get: credential, renewIfDue } = yield* instance(home);
  return { credential, renewIfDue, instance, home, asked, saveLogin, signOut: fs.remove(file) };
});

describe("makeCodexVmCredential", () => {
  it.effect("has the host's Codex renew a login once, however many VMs ask", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const fs = yield* FileSystem.FileSystem;
      let renewals = 0;
      const renewed = (count: number) => token(`renewed-${count}`, 200 * MINUTE);
      const { credential, instance, home, asked, saveLogin } = yield* setup(
        Effect.fnUntraced(function* ({ renew, saveLogin }) {
          if (renew || renewals === 0) yield* saveLogin(chatGptLogin(renewed(++renewals)));
          return facts({ account: "chatgpt" });
        }),
      );
      const link = `${home}-link`;
      yield* Effect.acquireRelease(fs.symlink(home, link), () => Effect.ignore(fs.remove(link)));
      const { get: other } = yield* instance(link);
      yield* saveLogin(chatGptLogin(token("expired", 99 * MINUTE)));

      // Another instance with the same home asks for itself, and finds it renewed.
      const answers = yield* Effect.all([credential({}), credential({}), other({})], {
        concurrency: "unbounded",
      });
      const expected = (count: number) => ({
        type: "chatgpt" as const,
        accessToken: renewed(count),
        accountId: "account",
      });
      assert.deepEqual(answers, [expected(1), expected(1), expected(1)]);
      assert.deepEqual(asked, [false, false]);

      // ChatGPT refuses that one too, and says so late to some.
      const refusedFirst = { rejected: renewed(1) };
      yield* Effect.all([credential(refusedFirst), other(refusedFirst)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(yield* credential(refusedFirst), expected(2));
      assert.equal(renewals, 2);
      // ... and the next: a guest that can have that happen gets no renewal each time.
      yield* TestClock.adjust(MINUTE);
      assert.deepEqual(yield* credential({ rejected: renewed(2) }), expected(2));
      assert.deepEqual(yield* other({ rejected: renewed(2) }), expected(2));
      assert.equal(renewals, 2);
      yield* TestClock.adjust(10 * MINUTE);
      assert.deepEqual(yield* credential({ rejected: renewed(2) }), expected(3));

      // Early enough that Codex is told to: by itself it allows 20 seconds, then spends it again.
      yield* TestClock.setTime(191 * MINUTE);
      yield* credential({});
      assert.equal(asked.at(-1), true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tries a refused token's renewal again soon when it failed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const { credential, asked, saveLogin } = yield* setup(() =>
        Effect.succeed(facts({ account: "chatgpt" })),
      );
      const rejected = token("host", 200 * MINUTE);
      yield* saveLogin(chatGptLogin(rejected));
      const forced = () => asked.filter((renew) => renew).length;
      yield* credential({});
      for (const _ of [1, 2]) yield* credential({ rejected });
      assert.equal(forced(), 1);
      yield* TestClock.adjust(MINUTE);
      for (const _ of [1, 2]) yield* credential({ rejected });
      assert.equal(forced(), 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Its refresh token is spent by then, so the user would be signed out of Codex.
  it.effect("lets a renewal end, whoever stops waiting for it and also when it is closed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const spent = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const renewed = token("renewed", 200 * MINUTE);
      const scope = yield* Scope.make();
      const { instance, home, saveLogin } = yield* setup(({ saveLogin }) =>
        Deferred.succeed(spent, undefined).pipe(
          Effect.andThen(Deferred.await(answered)),
          Effect.andThen(saveLogin(chatGptLogin(renewed))),
          Effect.as(facts({ account: "chatgpt" })),
        ),
      );
      const { get: credential } = yield* instance(home).pipe(Scope.provide(scope));
      yield* saveLogin(chatGptLogin(token("expired", 99 * MINUTE)));

      const stopped = yield* Effect.forkChild(credential({}));
      yield* Deferred.await(spent);
      yield* Fiber.interrupt(stopped);
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(closing);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      assert.include(yield* fs.readFileString(path.join(home, "auth.json")), renewed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every other host Codex from renewing, which finds a fresh login instead", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const renewed = token("renewed", 200 * MINUTE);
      // No VM may use this one, which the host's Codex still needs.
      const { renewIfDue, home, asked, saveLogin } = yield* setup(({ saveLogin }) =>
        saveLogin(chatGptLogin(renewed)).pipe(
          Effect.as(facts({ account: "chatgpt", requirements: {} })),
        ),
      );
      const started = yield* Queue.unbounded<unknown>();
      const renewal = yield* Deferred.make<Effect.Effect<void>>();
      const spawner = yield* makeHostCodexSpawner(renewal).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("piped");
              const login = yield* fs.readFileString(path.join(home, "auth.json"));
              const renews = command.options.env?.CODEX_REFRESH_TOKEN_URL_OVERRIDE === undefined;
              yield* Queue.offer(started, [command.args[0], login.includes(renewed), renews]);
              return yield* Effect.never;
            }),
          ),
        ),
      );
      const start = (argument: string) =>
        Effect.forkChild(
          spawner.spawn(ChildProcess.make("codex", [argument], { env: {}, extendEnv: true })),
          { startImmediately: true },
        );
      yield* saveLogin(chatGptLogin(token("expired", 99 * MINUTE)));

      yield* start("--version");
      yield* start("app-server");
      yield* start("exec");
      yield* Deferred.succeed(renewal, renewIfDue);
      yield* start("app-server").pipe(Effect.provideService(MayRenewHostLogin, true));
      assert.sameDeepMembers(yield* Queue.takeN(started, 4), [
        ["--version", false, false],
        ["app-server", true, false],
        ["exec", true, false],
        ["app-server", false, true],
      ]);
      assert.deepEqual(asked, [false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-vm-host-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("follows the login that the host has at each request", () =>
    Effect.gen(function* () {
      let host = facts({ account: "chatgpt" });
      const { credential, asked, saveLogin, signOut } = yield* setup(() => Effect.sync(() => host));
      const accessToken = token("first", 100 * MINUTE);
      yield* saveLogin(chatGptLogin(accessToken));
      const get = credential({});
      yield* get;
      assert.deepEqual(yield* get, { type: "chatgpt", accessToken, accountId: "account" });
      assert.equal(asked.length, 1);

      host = facts({ account: "chatgpt", routing: { chatgptAccountId: "other" } });
      yield* saveLogin(chatGptLogin(accessToken, "other"));
      assert.deepEqual(yield* get, { type: "chatgpt", accessToken, accountId: "other" });

      host = facts({ account: "apiKey" });
      yield* saveLogin(toJson({ auth_mode: "apikey", OPENAI_API_KEY: "sk-host" }));
      assert.deepEqual(yield* get, { type: "openAiKey", apiKey: "sk-host" });

      host = facts({});
      yield* signOut;
      assert.isUndefined(yield* get);

      // A login that died in place, then a new sign-in to the same account.
      const { credential: second, saveLogin: saveSecond } = yield* setup(() =>
        Effect.sync(() => host),
      );
      yield* saveSecond(chatGptLogin(accessToken));
      assert.isUndefined(yield* second({}));
      host = facts({ account: "chatgpt" });
      const again = token("again", 100 * MINUTE);
      yield* saveSecond(chatGptLogin(again));
      assert.deepEqual(yield* second({}), {
        type: "chatgpt",
        accessToken: again,
        accountId: "account",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses, with the reason, what the proxy can't do as the host's Codex would", () =>
    Effect.gen(function* () {
      const login = chatGptLogin(token("host", 100 * MINUTE));
      const apiKey = toJson({ auth_mode: "apikey", OPENAI_API_KEY: "sk-host" });
      const own = (provider: Record<string, unknown>) => ({
        model_provider: "own",
        model_providers: { own: { base_url: "https://api.openai.com/v1", ...provider } },
      });
      const cases: ReadonlyArray<readonly [object, string | undefined, RegExp]> = [
        [facts({ account: "chatgpt", routing: { accountRoutingOverride: "us" } }), login, /region/],
        [
          facts({ account: "chatgpt", routing: { backendOrigin: "https://gov.chatgpt.com" } }),
          login,
          /region/,
        ],
        // Switching workspaces changes the access token alone.
        [
          facts({ account: "chatgpt" }),
          chatGptLogin(token("host", 100 * MINUTE, true), "account", token("id", 100 * MINUTE)),
          /region/,
        ],
        [
          facts({ account: "chatgpt" }),
          chatGptLogin(token("host", 100 * MINUTE), "account", token("id", 100 * MINUTE, true)),
          /region/,
        ],
        [facts({ account: "chatgpt" }), chatGptLogin("opaque"), /which ChatGPT workspace/],
        [
          facts({ account: "chatgpt" }),
          chatGptLogin(token("host", 100 * MINUTE), "account", "opaque"),
          /which ChatGPT workspace/,
        ],
        // A Codex that words its policies in another way.
        [{ ...facts({ account: "chatgpt" }), requirements: {} }, login, /could not confirm/],
        [facts({ account: "chatgpt", requirements: {} }), login, /policy/],
        [facts({ account: "chatgpt", layer: "enterpriseManaged" }), login, /policy/],
        // Signed in, but not in the file, or as another account than the file's.
        [facts({ account: "chatgpt" }), undefined, /keyring/],
        [facts({ account: "chatgpt", routing: { chatgptAccountId: "other" } }), login, /keyring/],
        [facts({ account: "amazonBedrock" }), undefined, /kind of login/],
        [
          facts({ account: "apiKey", config: { openai_base_url: "https://proxy.example/v1" } }),
          apiKey,
          /address/,
        ],
        [
          facts({ account: "chatgpt", config: { chatgpt_base_url: "https://proxy.example" } }),
          login,
          /address/,
        ],
        [
          facts({ config: own({ env_key: "KEY", base_url: "https://x.example" }) }),
          login,
          /address/,
        ],
        [facts({ config: own({ env_key: "KEY", http_headers: { a: "b" } }) }), login, /address/],
        [facts({ config: own({ env_key: "MISSING" }) }), login, /MISSING/],
      ];
      for (const [host, saved, reason] of cases) {
        const { credential, saveLogin } = yield* setup(() => Effect.succeed(host), {
          KEY: "sk-own",
        });
        if (saved !== undefined) yield* saveLogin(saved);
        const answer = yield* credential({});
        assert.match(answer?.type === "refused" ? answer.message : `${answer?.type}`, reason);
      }

      const { credential } = yield* setup(
        () => Effect.succeed(facts({ config: own({ env_key: "KEY" }) })),
        { KEY: "sk-own" },
      );
      assert.deepEqual(yield* credential({}), {
        type: "openAiKey",
        apiKey: "sk-own",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a good login while the host's Codex can't be asked, but not for long", () =>
    Effect.gen(function* () {
      let host: Effect.Effect<unknown, { readonly _tag: string }> = Effect.succeed(
        facts({ account: "chatgpt" }),
      );
      const { credential, saveLogin } = yield* setup(() => Effect.suspend(() => host));
      yield* saveLogin(chatGptLogin(token("host", 1000 * MINUTE)));
      const type = Effect.map(credential({}), (answer) => answer?.type);
      assert.equal(yield* type, "chatgpt");

      host = Effect.fail({ _tag: "Down" });
      yield* TestClock.adjust(61 * MINUTE);
      assert.equal(yield* type, "chatgpt");
      yield* TestClock.adjust(10 * MINUTE);
      assert.equal(yield* type, "refused");

      host = Effect.succeed(facts({ account: "chatgpt" }));
      yield* TestClock.adjust(MINUTE);
      assert.equal(yield* type, "chatgpt");
      host = Effect.succeed(facts({ account: "chatgpt", requirements: {} }));
      yield* TestClock.adjust(60 * MINUTE);
      assert.equal(yield* type, "refused");
      host = Effect.fail({ _tag: "Down" });
      yield* TestClock.adjust(6 * MINUTE);
      assert.equal(yield* type, "refused");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
