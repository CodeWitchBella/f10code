// Usage: node .agents/skills/rebase/migration-paths.mjs PRE POST (from a checkout with `vp i` done).
// Builds the database along path A (PRE's migrations, seed, POST's) and path B (POST's upstream
// migrations around the upstream seed, PRE's fork migrations, fork seed, POST's), diffs the two,
// and exits 1 on any difference. See SKILL.md step 5.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

const [pre, post] = process.argv.slice(2);
if (!pre || !post) {
  console.error("usage: migration-paths.mjs PRE POST");
  process.exit(2);
}
const root = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const skillDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const work = NodeFS.mkdtempSync(NodePath.join(root, "apps/server/.migration-paths-"));
const problems = [];
// Timestamps written during this run differ between paths by when each step ran.
const runStart = new Date().toISOString().slice(0, 10);
const maskNow = (json) =>
  json.replace(/"(\d{4}-\d{2}-\d{2})T[\d:.]+Z"/g, (m, day) => (day >= runStart ? '"<now>"' : m));
const notes = [];

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" });

function extract(ref, name) {
  const dir = NodePath.join(work, name);
  NodeFS.mkdirSync(dir);
  NodeChildProcess.execFileSync(
    "sh",
    ["-c", `git archive "$1" apps/server/src packages | tar -x -C "$2"`, "-", ref, dir],
    {
      cwd: root,
    },
  );
  // Each ref's migrations get that ref's own workspace packages; npm packages come from this checkout.
  const scope = NodePath.join(dir, "node_modules/@t3tools");
  NodeFS.mkdirSync(scope, { recursive: true });
  for (const name of NodeFS.readdirSync(NodePath.join(dir, "packages"))) {
    NodeFS.symlinkSync(NodePath.join(dir, "packages", name), NodePath.join(scope, name));
    const installed = NodePath.join(root, "packages", name, "node_modules");
    if (!NodeFS.existsSync(installed)) continue;
    // Without the checkout's own @t3tools links, which would mix its packages into the other ref.
    const modules = NodePath.join(dir, "packages", name, "node_modules");
    NodeFS.mkdirSync(modules);
    for (const entry of NodeFS.readdirSync(installed)) {
      if (entry !== "@t3tools")
        NodeFS.symlinkSync(NodePath.join(installed, entry), NodePath.join(modules, entry));
    }
  }
  return NodePath.join(dir, "apps/server/src/persistence");
}

async function load(persistence) {
  const forkPath = NodePath.join(persistence, "ForkMigrations.ts");
  return {
    upstream: await import(NodeURL.pathToFileURL(NodePath.join(persistence, "Migrations.ts")).href),
    fork: NodeFS.existsSync(forkPath)
      ? await import(NodeURL.pathToFileURL(forkPath).href)
      : undefined,
  };
}

const seedStatements = NodeFS.readFileSync(NodePath.join(skillDir, "migration-seed.sql"), "utf8")
  .split(/;\s*$/m)
  .map((s) => s.trim())
  .filter((s) => s && !/^(--[^\n]*\n?)+$/.test(s))
  .map((sql) => ({ sql, table: /INSERT\s+INTO\s+"?(\w+)/i.exec(sql)?.[1] }));

const tablesOf = (db) =>
  db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);

function seed(file, label, which) {
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  const tables = new Set(tablesOf(db));
  for (const { sql, table } of seedStatements) {
    const isFork = table?.startsWith("f10_");
    if ((which === "upstream" && isFork) || (which === "fork" && !isFork)) continue;
    if (!tables.has(table)) continue;
    try {
      db.exec(sql);
    } catch (error) {
      problems.push(`${label}: seed into ${table} failed: ${error.message}`);
    }
  }
  if (which !== "upstream") {
    for (const table of tables) {
      if (!table.startsWith("f10_") || table === "f10_migrations") continue;
      const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get();
      if (n === 0 && !seedStatements.some((s) => s.table === table))
        problems.push(`${label}: no seed row for ${table}; add one to migration-seed.sql`);
    }
  }
  db.close();
}

const deps = NodePath.join(work, "deps.mjs");
NodeFS.writeFileSync(
  deps,
  `export * as Effect from "effect/Effect";
export * as SqlClient from "effect/sql/SqlClient";
export * as References from "effect/References";
export * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
`,
);
const { Effect, SqlClient, References, NodeSqliteClient } = await import(
  NodeURL.pathToFileURL(deps).href
);

// Like the server's setup: foreign keys on, so a table rebuild cascades the way it would for users.
const migrate = (file, effect) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      return yield* effect;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: file })),
      Effect.provideService(References.MinimumLogLevel, "Warn"),
    ),
  );

function dump(file) {
  const db = new NodeSqlite.DatabaseSync(file);
  const schema = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
    .all()
    .map((r) => `${r.type} ${r.name} ON ${r.tbl_name}: ${(r.sql ?? "").replace(/\s+/g, " ")}`);
  const rows = {};
  for (const table of tablesOf(db).sort()) {
    const ledger = table === "effect_sql_migrations" || table === "f10_migrations";
    const cols = ledger ? "migration_id, name" : "*";
    rows[table] = db
      .prepare(`SELECT ${cols} FROM "${table}"`)
      .all()
      .map((r) => maskNow(JSON.stringify(r)))
      .sort();
  }
  db.close();
  return { schema, rows };
}

function diffLists(label, a, b) {
  const onlyA = a.filter((x) => !b.includes(x));
  const onlyB = b.filter((x) => !a.includes(x));
  for (const x of onlyA) problems.push(`${label} only in A: ${x}`);
  for (const x of onlyB) problems.push(`${label} only in B: ${x}`);
}

try {
  const P = await load(extract(pre, "pre"));
  const Q = await load(extract(post, "post"));
  const preHead = Math.max(...P.upstream.migrationManifest.map(([id]) => id));
  const postHead = Math.max(...Q.upstream.migrationManifest.map(([id]) => id));

  const preNames = new Map(P.upstream.migrationManifest);
  const added = Q.upstream.migrationManifest.filter(([id]) => !preNames.has(id));
  for (const [id, name] of Q.upstream.migrationManifest) {
    const old = preNames.get(id);
    if (old !== undefined && old !== name)
      problems.push(`upstream id ${id} renamed: ${old} -> ${name}`);
  }
  notes.push(
    `upstream head ${preHead} -> ${postHead}; new: ${added.map(([i, n]) => `${i}_${n}`).join(", ") || "none"}`,
  );

  const a = NodePath.join(work, "a.sqlite");
  await migrate(a, P.upstream.runMigrations());
  seed(a, "A", "all");
  await migrate(a, Q.upstream.runMigrations());

  const b = NodePath.join(work, "b.sqlite");
  await migrate(b, Q.upstream.runMigrations({ toMigrationInclusive: preHead }));
  seed(b, "B", "upstream");
  await migrate(b, Q.upstream.runMigrations({ toMigrationInclusive: postHead }));
  if (P.fork) await migrate(b, P.fork.runForkMigrations());
  seed(b, "B", "fork");
  await migrate(b, Q.upstream.runMigrations());

  const A = dump(a);
  const B = dump(b);
  diffLists("schema", A.schema, B.schema);
  for (const table of new Set([...Object.keys(A.rows), ...Object.keys(B.rows)])) {
    diffLists(`row ${table}`, A.rows[table] ?? [], B.rows[table] ?? []);
  }

  // Static flags: new upstream migrations that touch fork names or tables fork rows reference.
  const db = new NodeSqlite.DatabaseSync(b);
  const parents = new Set();
  for (const t of tablesOf(db).filter((t) => t.startsWith("f10_"))) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${t}")`).all()) parents.add(fk.table);
  }
  db.close();
  notes.push(`f10_ tables reference: ${[...parents].sort().join(", ") || "nothing"}`);
  const preFiles = new Set(
    git("ls-tree", "-r", "--name-only", pre, "apps/server/src/persistence/Migrations/").split("\n"),
  );
  const newFiles = git(
    "ls-tree",
    "-r",
    "--name-only",
    post,
    "apps/server/src/persistence/Migrations/",
  )
    .split("\n")
    .filter((f) => f && !preFiles.has(f));
  for (const file of newFiles) {
    const text = git("show", `${post}:${file}`);
    if (/\bf10_/.test(text)) notes.push(`CARE ${file} mentions f10_`);
    for (const table of parents) {
      if (new RegExp(`\\b${table}\\b`).test(text) && /\b(DROP|RENAME|ALTER)\b/i.test(text)) {
        notes.push(`CARE ${file} alters/drops/renames near ${table}, which f10_ rows reference`);
      }
    }
  }
} catch (error) {
  problems.push(`migration failed: ${error?.message ?? error}`);
} finally {
  NodeFS.rmSync(work, { recursive: true, force: true });
}

for (const n of notes) console.log(n);
if (problems.length > 0) {
  console.log(`\nPaths differ (${problems.length}):`);
  for (const p of problems) console.log(`  ${p}`);
  process.exit(1);
}
console.log("\nPaths A and B produce the same schema and rows.");
