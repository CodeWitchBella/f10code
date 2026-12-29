// strict.ts <name> <output> <exit code>: fails unless the suite exited 0 and every row that expected-rows.txt lists for the
// parts it ran says PASS. STRICT=write records the rows of this run instead.
import fs from "node:fs";
const [name = "", output = "", code = "1"] = process.argv.slice(2);
const LIST = `${import.meta.dirname}/../expected-rows.txt`;
const verdicts = new Map<string, string>();
let part = "";
const parts = new Set<string>();
const text = fs.readFileSync(output, "utf8");
const hasParts = /^## /m.test(text);
for (const line of text.split("\n")) {
  const heading = /^## (?:part: )?(\S+)$/.exec(line)?.[1];
  if (heading) parts.add((part = heading));
  const verdict = / \| (PASS|FAIL|NOT RUN)$/.exec(line)?.[1];
  // Parts print their rows under a heading at the end; anything before that is their live output.
  if (!verdict || (hasParts && !part)) continue;
  const row = `${[name, part].filter(Boolean).join(" ")} | ${line.split(" | ")[0]}`;
  if (verdicts.get(row) !== "FAIL") verdicts.set(row, verdict);
}
if (!hasParts) parts.add("");
const listed = fs.existsSync(LIST) ? fs.readFileSync(LIST, "utf8").split("\n").filter(Boolean) : [];
const prefixes = [...parts].map((p) => `${[name, p].filter(Boolean).join(" ")} | `);
const mine = (row: string) => prefixes.some((p) => row.startsWith(p));
if (process.env.STRICT === "write") {
  const rows = [...listed.filter((row) => !mine(row)), ...verdicts.keys()];
  fs.writeFileSync(LIST, `${[...new Set(rows)].sort().join("\n")}\n`);
}
const expected =
  process.env.STRICT === "write" ? [...verdicts.keys()] : listed.filter((row) => mine(row));
const problems = [
  ...expected
    .filter((row) => verdicts.get(row) !== "PASS")
    .map((row) => `${verdicts.get(row) ?? "MISSING"}: ${row}`),
  ...[...verdicts.keys()]
    .filter((row) => !expected.includes(row))
    .map((row) => `not in expected-rows.txt (record it with STRICT=write): ${row}`),
  ...prefixes
    .filter((p) => !expected.some((row) => row.startsWith(p)))
    .map((p) => `no rows expected for "${p.slice(0, -3)}"`),
  ...(code === "0" ? [] : [`the suite exited ${code}`]),
];
for (const problem of problems) console.log(`STRICT ${problem}`);
console.log(`STRICT ${name}: ${expected.length} rows, ${problems.length} problems`);
process.exit(problems.length > 0 ? 1 : 0);
