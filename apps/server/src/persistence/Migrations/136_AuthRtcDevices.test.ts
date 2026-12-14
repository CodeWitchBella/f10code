import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as AuthPairingLinks from "../AuthPairingLinks.ts";
import * as AuthSessions from "../AuthSessions.ts";
import { runMigrations } from "../Migrations.ts";
import Migration0136 from "./136_AuthRtcDevices.ts";

const layer = it.layer(
  Layer.mergeAll(AuthSessions.layer, AuthPairingLinks.layer).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
);

layer("136_AuthRtcDevices", (it) => {
  it.effect("keeps sessions and pairing links from before RTC readable and out of RTC", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
      yield* runMigrations({ toMigrationInclusive: 135 });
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

      yield* runMigrations({ toMigrationInclusive: 136 });
      // Safe to run again if the fork renumbers it.
      yield* Migration0136;

      const now = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
      const session = yield* sessions.getById({ sessionId: AuthSessionId.make("session-dpop") });
      assert.isUndefined(Option.getOrThrow(session).transport);
      assert.deepStrictEqual(
        (yield* sessions.listActive({ now })).map((row) => row.sessionId),
        ["session-dpop"],
      );
      assert.deepStrictEqual(yield* sessions.listLiveRtcDevices({ now }), []);
      assert.deepStrictEqual(
        (yield* pairingLinks.listActive({ now })).map((row) => row.id),
        ["link-plain"],
      );
      // A link minted before RTC has no pairing mailbox, so no RTC client can pair with it.
      assert.deepStrictEqual(yield* pairingLinks.listActiveRtc({ now }), []);
    }),
  );
});
