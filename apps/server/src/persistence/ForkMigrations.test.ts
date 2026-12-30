import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
      assert.deepStrictEqual(
        (yield* pairingLinks.listActive({ now })).map((row) => row.id),
        ["link-plain"],
      );
    }),
  );

  it.effect("leaves sessions paired over Node's RTC before f10-gateway out of listings", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* AuthSessions.AuthSessionRepository;
      yield* runMigrations();
      for (const id of ["session-rtc", "session-plain"]) {
        yield* sql`
          INSERT INTO auth_sessions (
            session_id, subject, scopes, method, client_device_type, issued_at, expires_at
          )
          VALUES (
            ${id}, 'one-time-token', '["orchestration:read"]', 'dpop-access-token', 'mobile',
            '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'
          )
        `;
      }
      yield* sql`
        INSERT INTO f10_rtc_devices (
          session_id, signing_public_key, kem_public_key, mailbox_id, created_at
        )
        VALUES ('session-rtc', 'sig', 'kem', 'mailbox', '2026-12-01T00:00:00.000Z')
      `;
      const now = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
      const listed = (yield* sessions.listActive({ now })).map((row) => String(row.sessionId));
      assert.include(listed, "session-plain");
      assert.notInclude(listed, "session-rtc");
    }),
  );
});
