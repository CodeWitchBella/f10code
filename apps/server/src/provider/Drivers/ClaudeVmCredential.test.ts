import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeVmCredential } from "./ClaudeVmCredential.ts";

const MINUTE = 60_000;

const storedLogin = (accessToken: string, expiresAt: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken,
      refreshToken: "never-read",
      expiresAt,
      scopes: ["user:inference"],
    },
  });

const setup = Effect.fn(function* (input?: {
  readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly authType?: string;
  readonly customEndpoint?: boolean;
  /** What the host CLI's refresh writes to the login file. */
  readonly refreshedLogin?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-vm-credential-" });
  const credentialsFile = path.join(directory, ".credentials.json");
  const refreshes = yield* Ref.make(0);
  const credential = yield* makeClaudeVmCredential({
    instanceEnvironment: (input?.environment ?? []).map((variable) => ({
      ...variable,
      sensitive: true,
    })),
    probedAuthType: Effect.succeed(input?.authType),
    customEndpoint: input?.customEndpoint ?? false,
    credentialsFile,
    refreshLogin: Effect.gen(function* () {
      yield* Ref.update(refreshes, (count) => count + 1);
      if (input?.refreshedLogin !== undefined) {
        yield* fs.writeFileString(credentialsFile, input.refreshedLogin).pipe(Effect.orDie);
      }
    }),
  });
  return { credential, credentialsFile, refreshes, fs };
});

describe("makeClaudeVmCredential", () => {
  it.effect(
    "uses the instance's own env token or API key, following the probe, only for Anthropic's API",
    () =>
      Effect.gen(function* () {
        const oauth = yield* setup({
          environment: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: " sk-ant-oat01-env " }],
        });
        assert.deepEqual(yield* oauth.credential({ refresh: false }), {
          type: "oauth",
          accessToken: "sk-ant-oat01-env",
        });

        const apiKey = yield* setup({
          environment: [{ name: "ANTHROPIC_API_KEY", value: "sk-key" }],
        });
        assert.deepEqual(yield* apiKey.credential({ refresh: true }), {
          type: "apiKey",
          apiKey: "sk-key",
        });
        assert.equal(yield* Ref.get(apiKey.refreshes), 0);

        const both = [
          { name: "ANTHROPIC_API_KEY", value: "sk-key" },
          { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-env" },
        ];
        const probedKey = yield* setup({ environment: both, authType: "apiKey" });
        assert.equal((yield* probedKey.credential({ refresh: false }))?.type, "apiKey");
        const probedToken = yield* setup({ environment: both, authType: "max" });
        assert.equal((yield* probedToken.credential({ refresh: false }))?.type, "oauth");

        // A gateway's key would otherwise reach Anthropic's API.
        const key = [{ name: "ANTHROPIC_API_KEY", value: "gateway-key" }];
        for (const gateway of [
          { environment: key, customEndpoint: true },
          { environment: key, authType: "customEndpoint" },
          { environment: key, authType: "bedrock" },
        ]) {
          assert.isUndefined(yield* (yield* setup(gateway)).credential({ refresh: false }));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads the stored login on every request and renews it through the CLI near expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * MINUTE);
        const { credential, credentialsFile, refreshes, fs } = yield* setup({
          refreshedLogin: storedLogin("sk-ant-oat01-renewed", 200 * MINUTE),
        });
        assert.isUndefined(yield* credential({ refresh: false }));

        yield* fs.writeFileString(credentialsFile, storedLogin("sk-ant-oat01-first", 110 * MINUTE));
        assert.deepEqual(yield* credential({ refresh: false }), {
          type: "oauth",
          accessToken: "sk-ant-oat01-first",
        });
        assert.equal(yield* Ref.get(refreshes), 0);

        // Inside the CLI's own refresh window: one refresh, however many requests wait on it.
        yield* TestClock.adjust(7 * MINUTE);
        const answers = yield* Effect.all(
          [credential({ refresh: false }), credential({ refresh: false })],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(
          answers.map((answer) => answer?.type === "oauth" && answer.accessToken),
          ["sk-ant-oat01-renewed", "sk-ant-oat01-renewed"],
        );
        assert.equal(yield* Ref.get(refreshes), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "is signed out when the stored login is expired or wiped and a refresh does not help",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * MINUTE);
        const expired = yield* setup();
        yield* expired.fs.writeFileString(
          expired.credentialsFile,
          storedLogin("sk-ant-oat01-old", 90 * MINUTE),
        );
        assert.isUndefined(yield* expired.credential({ refresh: false }));
        assert.equal(yield* Ref.get(expired.refreshes), 1);

        const wiped = yield* setup();
        yield* wiped.fs.writeFileString(wiped.credentialsFile, storedLogin("", 0));
        assert.isUndefined(yield* wiped.credential({ refresh: true }));
        assert.equal(yield* Ref.get(wiped.refreshes), 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("asks the CLI again after the API rejected a stored login", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100 * MINUTE);
      const { credential, credentialsFile, refreshes, fs } = yield* setup({
        refreshedLogin: storedLogin("sk-ant-oat01-renewed", 200 * MINUTE),
      });
      yield* fs.writeFileString(credentialsFile, storedLogin("sk-ant-oat01-revoked", 150 * MINUTE));
      assert.deepEqual(yield* credential({ refresh: true }), {
        type: "oauth",
        accessToken: "sk-ant-oat01-renewed",
      });
      assert.equal(yield* Ref.get(refreshes), 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
