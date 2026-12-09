// Usage: node missing-lines.mjs OLD_BASE RESHAPED [HEAD]
// Lists lines the branch added (OLD_BASE..RESHAPED) that no longer appear in HEAD's copy of the
// same file, ignoring indentation. A resolution that drops a VM check or test shows up here; so
// does a line upstream legitimately rewrote, so read each hit rather than restoring it blindly.
import * as NodeChildProcess from "node:child_process";

const [oldBase, reshaped, head = "HEAD"] = process.argv.slice(2);
if (!oldBase || !reshaped) {
  process.stderr.write("usage: node missing-lines.mjs OLD_BASE RESHAPED [HEAD]\n");
  process.exit(2);
}

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });
// Catalogs are merged by key and regenerated; the lockfile is taken from upstream.
const skip = (path) =>
  /^apps\/[^/]+\/src\/i18n\/translations\/.*\.json$/.test(path) ||
  path === "pnpm-lock.yaml" ||
  path === "nix/unwrapped.nix";

let total = 0;
for (const path of git("diff", "--name-only", "--diff-filter=AM", oldBase, reshaped)
  .split("\n")
  .filter((path) => path && !skip(path))) {
  const added = git("diff", "-U0", oldBase, reshaped, "--", path)
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1).trim())
    .filter((line) => line.length > 1);
  let now;
  try {
    now = new Set(
      git("show", `${head}:${path}`)
        .split("\n")
        .map((line) => line.trim()),
    );
  } catch {
    process.stdout.write(`== ${path}: gone from ${head}\n`);
    total += added.length;
    continue;
  }
  const missing = added.filter((line) => !now.has(line));
  if (missing.length === 0) continue;
  total += missing.length;
  process.stdout.write(`== ${path}: ${missing.length} of ${added.length} added lines missing\n`);
  for (const line of missing) process.stdout.write(`   ${line.slice(0, 140)}\n`);
}
process.stdout.write(`${total} missing line(s)\n`);
