import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Column checks keep this safe to renumber when the fork's migration ids are realigned upstream.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const sessionColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_sessions)
  `;
  if (!sessionColumns.some((column) => column.name === "rtc_signing_public_key")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN rtc_signing_public_key TEXT`;
  }
  if (!sessionColumns.some((column) => column.name === "rtc_kem_public_key")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN rtc_kem_public_key TEXT`;
  }
  if (!sessionColumns.some((column) => column.name === "rtc_mailbox_id")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN rtc_mailbox_id TEXT`;
  }

  const pairingLinkColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_pairing_links)
  `;
  if (!pairingLinkColumns.some((column) => column.name === "rtc_mailbox_id")) {
    yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN rtc_mailbox_id TEXT`;
  }
});
