import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as AuthPairingLinks from "./AuthPairingLinks.ts";
import * as AuthSessions from "./AuthSessions.ts";
import { forkMigrationManifest } from "./ForkMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

const upstreamHead = Math.max(...migrationManifest.map(([id]) => id));

const layer = it.layer(
  Layer.mergeAll(AuthSessions.layer, AuthPairingLinks.layer).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
);

const schemaObjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_master ORDER BY name
  `;
  return new Map(rows.map((row) => [row.name, row.sql]));
});

layer("fork migrations", (it) => {
  it.effect("add only f10_ tables to a database at upstream's head and keep its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
      yield* runMigrations({ toMigrationInclusive: upstreamHead });
      yield* sql`
        INSERT INTO auth_sessions (
          session_id, subject, scopes, method, client_device_type, issued_at, expires_at,
          proof_key_thumbprint
        )
        VALUES (
          'session-dpop', 'one-time-token', '["orchestration:read"]', 'dpop-access-token',
          'desktop', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'jwk-thumbprint'
        )
      `;
      yield* sql`
        INSERT INTO auth_pairing_links (
          id, credential, method, scopes, subject, created_at, expires_at
        )
        VALUES (
          'link-plain', 'ABCDEFGHJKLM', 'one-time-token', '["orchestration:read"]',
          'one-time-token', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'
        )
      `;
      const before = yield* schemaObjects;

      yield* runMigrations();

      // Fork migrations may only add f10_ objects; upstream's schema must stay byte-for-byte.
      const after = yield* schemaObjects;
      for (const [name, definition] of before) assert.strictEqual(after.get(name), definition);
      const added = [...after.keys()].filter((name) => !before.has(name));
      assert.isNotEmpty(added);
      for (const name of added) assert.match(name, /^(sqlite_autoindex_)?f10_/);
      const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM f10_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        recorded.map((row) => [row.migration_id, row.name]),
        forkMigrationManifest.map(([id, name]) => [id, name]),
      );

      const now = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
      const session = yield* sessions.getById({ sessionId: AuthSessionId.make("session-dpop") });
      assert.isUndefined(Option.getOrThrow(session).transport);
      assert.deepStrictEqual(yield* sessions.listLiveRtcDevices({ now }), []);
      // A link minted before RTC has no pairing mailbox, so no RTC client can pair with it.
      assert.deepStrictEqual(
        (yield* pairingLinks.listActive({ now })).map((row) => row.id),
        ["link-plain"],
      );
      assert.deepStrictEqual(yield* pairingLinks.listActiveRtc({ now }), []);
    }),
  );

  it.effect("does not create a session whose RTC device cannot be stored", () =>
    Effect.gen(function* () {
      const sessions = yield* AuthSessions.AuthSessionRepository;
      yield* runMigrations();
      const issuedAt = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
      const device = (sessionId: string) => ({
        sessionId: AuthSessionId.make(sessionId),
        subject: "one-time-token",
        scopes: ["orchestration:read" as const],
        method: "dpop-access-token" as const,
        client: {
          label: null,
          ipAddress: null,
          userAgent: null,
          deviceType: "desktop" as const,
          os: null,
          browser: null,
        },
        issuedAt,
        expiresAt: DateTime.makeUnsafe("2027-01-14T00:00:00.000Z"),
        proofKeyThumbprint: `rtc1:${"k".repeat(43)}`,
        rtcDevice: {
          keys: { sig: "s".repeat(130), kem: "m".repeat(130) },
          mailboxId: "A".repeat(22),
        },
      });
      yield* sessions.create(device("session-a"));
      // The same mailbox id is unique, so storing the second device fails.
      const exit = yield* Effect.exit(sessions.create(device("session-b")));
      assert.isTrue(Exit.isFailure(exit));
      assert.isTrue(
        Option.isNone(yield* sessions.getById({ sessionId: AuthSessionId.make("session-b") })),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* sessions.getById({ sessionId: AuthSessionId.make("session-a") }))
          .transport,
        "rtc",
      );
    }),
  );
});
