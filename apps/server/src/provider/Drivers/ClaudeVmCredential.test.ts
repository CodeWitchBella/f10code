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
  readonly environment?: Readonly<Record<string, string>>;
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
  const { get: credential, guestAuth } = yield* makeClaudeVmCredential({
    environment: input?.environment ?? {},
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
  return { credential, guestAuth, credentialsFile, refreshes, fs };
});

describe("makeClaudeVmCredential", () => {
  it.effect(
    "uses the CLI's env token or API key, following the probe, only for Anthropic's API",
    () =>
      Effect.gen(function* () {
        const oauth = yield* setup({
          environment: { CLAUDE_CODE_OAUTH_TOKEN: " sk-ant-oat01-env " },
        });
        assert.deepEqual(yield* oauth.credential({ refresh: false }), {
          type: "oauth",
          accessToken: "sk-ant-oat01-env",
        });

        const apiKey = yield* setup({ environment: { ANTHROPIC_API_KEY: "sk-key" } });
        assert.deepEqual(yield* apiKey.credential({ refresh: true }), {
          type: "apiKey",
          apiKey: "sk-key",
        });
        assert.equal(yield* Ref.get(apiKey.refreshes), 0);

        // The guest's placeholder names the credential the proxy injects, whatever the probe says.
        const both = { ANTHROPIC_API_KEY: "sk-key", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-env" };
        for (const [authType, type] of [
          ["apiKey", "apiKey"],
          ["max", "oauth"],
        ] as const) {
          const probed = yield* setup({ environment: both, authType });
          assert.equal((yield* probed.credential({ refresh: false }))?.type, type);
          assert.equal(yield* probed.guestAuth, type);
        }

        // A gateway's key would otherwise reach Anthropic's API.
        const key = { ANTHROPIC_API_KEY: "gateway-key" };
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
