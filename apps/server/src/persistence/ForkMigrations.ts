import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Migrator from "effect/sql/Migrator";

import ForkMigration0001 from "./ForkMigrations/001_RtcDevices.ts";
import ForkMigration0002 from "./ForkMigrations/002_VmAccessSettings.ts";
import ForkMigration0003 from "./ForkMigrations/003_VmTaskRaises.ts";

// F10-only schema. Its own ledger and numbering keep upstream's ids free, so upstream merges never
// collide. A fork migration may only create `f10_` tables and indexes; it never alters upstream's.
const FORK_MIGRATIONS_TABLE = "f10_migrations";

const forkMigrationEntries = [
  [1, "RtcDevices", ForkMigration0001],
  [2, "VmAccessSettings", ForkMigration0002],
  [3, "VmTaskRaises", ForkMigration0003],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

const latestForkMigrationId = Math.max(...forkMigrationEntries.map(([id]) => id));

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return (rows[0]?.latestId ?? 0) < latestForkMigrationId;
});

const run = Migrator.make({});

/** Runs after upstream's migrations, which fork tables may reference. */
export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  // The Migrator takes the write lock even with nothing to run; CLI startup must not.
  if (!(yield* hasPendingForkMigrations())) return [];
  return yield* run({
    table: FORK_MIGRATIONS_TABLE,
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
});
