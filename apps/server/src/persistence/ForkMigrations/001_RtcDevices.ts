import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A session paired over RTC: the client's public keys and its device mailbox.
  yield* sql`
    CREATE TABLE f10_rtc_devices (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      signing_public_key TEXT NOT NULL,
      kem_public_key TEXT NOT NULL,
      mailbox_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )
  `;
  // Only plain pairing links get a pairing mailbox: they are the only grants RTC may pair with.
  yield* sql`
    CREATE TABLE f10_rtc_pairing_mailboxes (
      pairing_link_id TEXT PRIMARY KEY REFERENCES auth_pairing_links(id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL UNIQUE
    )
  `;
});
