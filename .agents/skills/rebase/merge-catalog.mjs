#!/usr/bin/env node
// Git merge driver for translation catalogs: `node merge-catalog.mjs %O %A %B %P`.
// Keys are hashes of the English text, so both sides' new keys belong in the result. Merges by
// key, writes the result to %A and formats it as `vp fmt` would. A key both sides changed
// differently falls back to Git's line merge, whose conflict markers exit non-zero.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const [basePath, oursPath, theirsPath, path] = process.argv.slice(2);

const lineMerge = () => {
  try {
    NodeChildProcess.execFileSync("git", [
      "merge-file",
      "-L",
      "ours",
      "-L",
      "base",
      "-L",
      "theirs",
      oursPath,
      basePath,
      theirsPath,
    ]);
    process.exit(0);
  } catch {
    process.exit(1);
  }
};

const read = (file, fallback) => {
  const text = NodeFS.readFileSync(file, "utf8");
  if (text.trim() === "" && fallback !== undefined) return fallback;
  return JSON.parse(text);
};

let base, ours, theirs;
try {
  base = read(basePath, {});
  ours = read(oursPath);
  theirs = read(theirsPath);
} catch {
  lineMerge();
}

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const merged = { ...ours };
for (const [key, value] of Object.entries(theirs)) {
  const added = !(key in base);
  const changed = !added && !same(base[key], value);
  if (!added && !changed) continue;
  if (!(key in merged) && !added) continue; // ours deleted it; the next `gt generate` restores it if still used
  if (!(key in merged) || same(merged[key], base[key])) merged[key] = value;
  else if (!same(merged[key], value)) lineMerge();
}
for (const key of Object.keys(base)) {
  if (!(key in theirs) && key in merged && same(merged[key], base[key])) delete merged[key];
}

const json = `${JSON.stringify(merged, null, 2)}\n`;
let formatted = json;
try {
  formatted = NodeChildProcess.execFileSync(
    "node_modules/.bin/vp",
    ["fmt", `--stdin-filepath=${path}`],
    {
      input: json,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
} catch {
  process.stderr.write(`merge-catalog: could not format ${path}; run vp fmt on it\n`);
}
NodeFS.writeFileSync(oursPath, formatted);
