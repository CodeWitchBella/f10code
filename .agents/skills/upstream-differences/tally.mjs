// Usage: node tally.mjs <run folder>
// Matches findings/*.md, verdicts/*.md and REPORT.md by finding ID. Prints the counts, then every finding that
// isn't inherent with its verdict. Exits 1 when an ID has no verdict, or isn't in the report once there is one.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [run, ...rest] = process.argv.slice(2);
if (run === undefined || rest.length > 0) {
  process.stderr.write("usage: node tally.mjs <run folder>\n");
  process.exit(2);
}

/** The `## ` sections of every file in a folder, as `{ file, heading, body }`. */
const sections = (folder) =>
  NodeFS.readdirSync(NodePath.join(run, folder))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .flatMap((name) =>
      NodeFS.readFileSync(NodePath.join(run, folder, name), "utf8")
        .split(/^## /m)
        .slice(1)
        .map((section) => {
          const [heading, ...body] = section.split("\n");
          return { file: `${folder}/${name}`, heading, body: body.join("\n").trim() };
        }),
    );

// `head` closes the pipe early.
process.stdout.on("error", () => process.exit(1));

const problems = [];
const findings = new Map();
for (const { file, heading, body } of sections("findings")) {
  const id = /^([A-Z]+-\d+): /.exec(heading)?.[1];
  if (id === undefined) {
    if (/^[A-Z]+-\d/.test(heading)) problems.push(`${file}: can't read the ID in "## ${heading}"`);
  } else if (findings.has(id)) problems.push(`${file}: ${id} is used twice`);
  else findings.set(id, { heading, kind: body.split("\n")[0], judged: false });
}

const counts = { "not inherent": 0, inherent: 0, "not real": 0 };
const kept = [];
for (const { file, heading, body } of sections("verdicts")) {
  const match = /^([A-Z]+-\d+)([a-z]?)\b.*: (not inherent|inherent|not real)(?: \(.*\))?\s*$/.exec(
    heading,
  );
  if (match === null) {
    if (/^[A-Z]+-\d/.test(heading)) problems.push(`${file}: no verdict in "## ${heading}"`);
    continue;
  }
  const [, id, part, verdict] = match;
  const finding = findings.get(id);
  if (finding === undefined) {
    problems.push(`${file}: ${id} has no finding`);
    continue;
  }
  finding.judged = true;
  counts[verdict] += 1;
  if (verdict === "not inherent") kept.push({ id: id + part, finding, heading, body });
}
for (const [id, { judged }] of findings) if (!judged) problems.push(`${id} has no verdict`);

const reportPath = NodePath.join(run, "REPORT.md");
if (NodeFS.existsSync(reportPath)) {
  const reported = new Set(NodeFS.readFileSync(reportPath, "utf8").match(/\b[A-Z]+-\d+[a-z]?\b/g));
  for (const { id } of kept)
    if (!reported.has(id) && !reported.has(id.replace(/[a-z]$/, "")))
      problems.push(`${id} is not in REPORT.md`);
} else {
  for (const { finding, heading, body } of kept)
    process.stdout.write(`${finding.heading}\n${finding.kind}\n-> ${heading}\n${body}\n\n`);
}

process.stdout.write(`${findings.size} findings, verdicts: ${JSON.stringify(counts)}\n`);
for (const problem of problems) process.stdout.write(`PROBLEM ${problem}\n`);
process.exitCode = problems.length > 0 ? 1 : 0;
