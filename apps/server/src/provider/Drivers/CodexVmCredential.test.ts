import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeCodexVmCredential } from "./CodexVmCredential.ts";

const MINUTE = 60_000;
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const token = (name: string, expiresAt: number) =>
  `e30.${Base64Url.encode(toJson({ exp: expiresAt / 1000 }))}.${name}`;
const chatGptLogin = (accessToken: string, accountId = "account") =>
  toJson({
    auth_mode: "chatgpt",
    tokens: {
      id_token: accessToken,
      access_token: accessToken,
      refresh_token: "never-read",
      account_id: accountId,
    },
  });

type AskHost = Parameters<typeof makeCodexVmCredential>[0]["askHost"];
type HostFacts = Effect.Success<ReturnType<AskHost>>;
const routing = (accountId = "account") => ({
  chatgptAccountId: accountId,
  backendOrigin: "https://chatgpt.com",
  accountRoutingOverride: "NO_CONSTRAINT",
});
const facts = (input: {
  readonly account?: string;
  readonly routing?: Partial<ReturnType<typeof routing>>;
  readonly config?: HostFacts["config"]["config"];
  readonly layer?: string;
  readonly requirements?: unknown;
}): HostFacts => ({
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
  }) => Effect.Effect<HostFacts>,
  environment: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-vm-credential-" });
  const file = path.join(home, "auth.json");
  const saveLogin = (text: string) => fs.writeFileString(file, text).pipe(Effect.orDie);
  const asked: Array<boolean> = [];
  const credential = yield* makeCodexVmCredential({
    environment,
    home,
    askHost: ({ renew }) => {
      asked.push(renew);
      return askHost({ renew, saveLogin });
    },
  });
  return { credential, asked, saveLogin, signOut: fs.remove(file) };
});

describe("makeCodexVmCredential", () => {
  it.effect("has the host's Codex renew a login once, however many VMs ask", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const renewed = token("renewed", 200 * MINUTE);
      const { credential, asked, saveLogin } = yield* setup(({ saveLogin }) =>
        saveLogin(chatGptLogin(renewed)).pipe(Effect.as(facts({ account: "chatgpt" }))),
      );
      yield* saveLogin(chatGptLogin(token("expired", 99 * MINUTE)));

      const answers = yield* Effect.all(
        [credential({ refresh: false }), credential({ refresh: false })],
        { concurrency: "unbounded" },
      );
      const expected = { type: "chatgpt" as const, accessToken: renewed, accountId: "account" };
      assert.deepEqual(answers, [expected, expected]);
      assert.deepEqual(asked, [false]);

      // ChatGPT refuses that one too: one more try, then none for a while.
      yield* Effect.all([credential({ refresh: true }), credential({ refresh: true })], {
        concurrency: "unbounded",
      });
      yield* credential({ refresh: true });
      assert.deepEqual(asked, [false, true]);
      yield* TestClock.adjust(MINUTE);
      yield* credential({ refresh: true });
      assert.deepEqual(asked, [false, true, true]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("follows the login that the host has at each request", () =>
    Effect.gen(function* () {
      let host = facts({ account: "chatgpt" });
      const { credential, asked, saveLogin, signOut } = yield* setup(() => Effect.sync(() => host));
      const accessToken = token("first", 100 * MINUTE);
      yield* saveLogin(chatGptLogin(accessToken));
      const get = credential({ refresh: false });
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
      const cases: ReadonlyArray<readonly [HostFacts, string | undefined, RegExp]> = [
        [facts({ account: "chatgpt", routing: { accountRoutingOverride: "us" } }), login, /region/],
        [
          facts({ account: "chatgpt", routing: { backendOrigin: "https://gov.chatgpt.com" } }),
          login,
          /region/,
        ],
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
        const answer = yield* credential({ refresh: false });
        assert.match(answer?.type === "refused" ? answer.message : `${answer?.type}`, reason);
      }

      const { credential } = yield* setup(
        () => Effect.succeed(facts({ config: own({ env_key: "KEY" }) })),
        { KEY: "sk-own" },
      );
      assert.deepEqual(yield* credential({ refresh: false }), {
        type: "openAiKey",
        apiKey: "sk-own",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
