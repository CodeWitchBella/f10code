#!/usr/bin/env node
// Usage: node resolve-imports.mjs [--dry-run] [path ...]   (default: every conflicted script file)
// Merges conflict hunks that hold only imports, name by name, and stages a file left with no markers.
// Needs the base in the markers (diff3, which git.sh sets). A hunk stays conflicted when a side holds
// anything else, both sides changed one name differently, or a name would be imported twice.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const args = process.argv.slice(2);
const dryRun = args[0] === "--dry-run";
if (dryRun) args.shift();
if (args.some((arg) => arg.startsWith("-"))) {
  process.stderr.write("usage: node resolve-imports.mjs [--dry-run] [path ...]\n");
  process.exit(2);
}

const git = (...argv) => NodeChildProcess.execFileSync("git", argv, { encoding: "utf8" });
process.chdir(git("rev-parse", "--show-toplevel").trim());
const conflicted = git("diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean);
for (const path of args) {
  if (conflicted.includes(path)) continue;
  process.stderr.write(`resolve-imports: ${path} is not conflicted; nothing was changed\n`);
  process.exit(2);
}
const paths = (args.length > 0 ? args : conflicted).filter((path) => /\.[cm]?[jt]sx?$/.test(path));

const MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?: |$)/;

/** Text split into plain line runs and conflict hunks, or undefined if the markers don't pair up. */
function parseMarkers(lines) {
  const parts = [];
  let plain = [];
  let hunk;
  let side;
  for (const line of lines) {
    const kind = MARKER.test(line) ? line[0] : undefined;
    if (kind === undefined) (hunk ? hunk[side] : plain).push(line);
    else if (kind === "<" && !hunk) {
      parts.push({ plain });
      hunk = { raw: [], ours: [], base: undefined, theirs: [] };
      side = "ours";
    } else if (kind === "|" && side === "ours") {
      hunk.base = [];
      side = "base";
    } else if (kind === "=" && (side === "ours" || side === "base")) side = "theirs";
    else if (kind === ">" && side === "theirs") {
      hunk.raw.push(line);
      parts.push(hunk);
      hunk = undefined;
      side = undefined;
      plain = [];
      continue;
    } else return undefined;
    hunk?.raw.push(line);
  }
  if (hunk) return undefined;
  parts.push({ plain });
  return parts;
}

const NAME = "[A-Za-z_$][\\w$]*";
const STATEMENT = new RegExp(
  `\\s*import\\b(?:\\s+(?<typeOnly>type)\\b(?!\\s*(?:,|from\\b(?!\\s+from\\b))))?` +
    `(?:\\s*(?<fallback>${NAME})\\s*(?:,|(?=\\s+from\\b)))?` +
    `(?:\\s*(?:\\*\\s*as\\s+(?<namespace>${NAME})|\\{(?<named>[\\w$\\s,]*)\\}))?` +
    `(?<from>\\s*from\\b)?\\s*(?<source>"[^"\\n]*")\\s*;`,
  "y",
);

/** The import statements the lines consist of, or undefined if there is anything else in them. */
function parseImports(lines) {
  const text = lines.join("\n");
  const statements = [];
  STATEMENT.lastIndex = 0;
  while (text.slice(STATEMENT.lastIndex).trim() !== "") {
    const match = STATEMENT.exec(text);
    if (!match) return undefined;
    const { typeOnly, fallback, namespace, named, from, source } = match.groups;
    const binds = fallback !== undefined || namespace !== undefined || named !== undefined;
    if (binds !== (from !== undefined)) return undefined;
    const names = [];
    if (fallback) names.push({ local: fallback, form: "default" });
    if (namespace) names.push({ local: namespace, form: "namespace" });
    for (const item of (named ?? "").split(",").map((entry) => entry.trim())) {
      if (item === "") continue;
      const parsed = new RegExp(
        `^(?<type>type\\s+(?!as\\b))?(?<name>${NAME})(?:\\s+as\\s+(?<local>${NAME}))?$`,
      ).exec(item);
      if (!parsed) return undefined;
      const { type, name, local } = parsed.groups;
      names.push({ local: local ?? name, form: `${type ? "type " : ""}${name}` });
    }
    if (binds && names.length === 0) return undefined;
    statements.push({ raw: match[0].trim(), typeOnly: Boolean(typeOnly), source, names });
  }
  return statements;
}

const keyOf = (statement, name) => (name ? name.local : `import ${statement.source}`);
const keysOf = (statements) =>
  statements.flatMap((statement) =>
    statement.names.length > 0
      ? statement.names.map((name) => keyOf(statement, name))
      : [keyOf(statement)],
  );

/** What each statement brings in: a key per local name (or per side-effect import) and its value. */
function bindings(statements) {
  const map = new Map();
  for (const statement of statements) {
    const items = statement.names.length > 0 ? statement.names : [undefined];
    for (const name of items) {
      const key = keyOf(statement, name);
      if (map.has(key)) return undefined;
      const type = name && (statement.typeOnly || name.form.startsWith("type "));
      const form = name?.form.replace(/^type /, "") ?? "";
      map.set(key, `${type ? "type " : ""}${form} from ${statement.source}`);
    }
  }
  return map;
}

function render({ raw, typeOnly, source, names, changed }) {
  if (!changed) return raw;
  const fallback = names.find((name) => name.form === "default");
  const namespace = names.find((name) => name.form === "namespace");
  const named = names
    .filter((name) => name !== fallback && name !== namespace)
    .map(({ local, form }) =>
      form.replace(/^type /, "") === local ? form : `${form} as ${local}`,
    );
  const head = `import ${typeOnly ? "type " : ""}`;
  const clauses = [];
  if (fallback) clauses.push(fallback.local);
  if (namespace) clauses.push(`* as ${namespace.local}`);
  if (named.length === 0) return `${head}${clauses.join(", ")} from ${source};`;
  const line = `${head}${[...clauses, `{ ${named.join(", ")} }`].join(", ")} from ${source};`;
  if (line.length <= 100) return line;
  const block = `{\n${named.map((name) => `  ${name},\n`).join("")}}`;
  return `${head}${[...clauses, block].join(", ")} from ${source};`;
}

/** Merged statements, or a string saying why the hunk needs a person. */
function mergeImports(base, ours, theirs) {
  const [was, left, right] = [base, ours, theirs].map(bindings);
  if (!was || !left || !right) return "a side imports one name twice";
  const keep = new Map();
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const [b, o, t] = [was.get(key), left.get(key), right.get(key)];
    const value = o === t ? o : o === b ? t : t === b ? o : null;
    if (value === null) return `both sides changed ${key}`;
    if (value !== undefined) keep.set(key, value);
  }

  // Upstream's statements in upstream's order, less what the fork removed.
  const placed = new Set();
  const result = [];
  const take = (statement, side) => {
    if (statement.names.length === 0) {
      const key = keyOf(statement);
      if (!keep.has(key) || placed.has(key)) return undefined;
      placed.add(key);
      return { ...statement };
    }
    const names = statement.names.filter(
      (name) => keep.get(name.local) === side.get(name.local) && !placed.has(name.local),
    );
    if (names.length === 0) return undefined;
    for (const name of names) placed.add(name.local);
    return { ...statement, names, changed: names.length !== statement.names.length };
  };
  for (const statement of ours) {
    const taken = take(statement, left);
    if (taken) result.push(taken);
  }
  // Then the fork's own names, joined to upstream's statement for the same module where there is one.
  let after = 0;
  for (const statement of theirs) {
    const taken = take(statement, right);
    const isNamed = (candidate) =>
      candidate.names.length > 0 && candidate.names.every((name) => name.form !== "namespace");
    const host = result.findIndex(
      (candidate) =>
        candidate.source === statement.source &&
        candidate.typeOnly === statement.typeOnly &&
        isNamed(candidate) &&
        isNamed(statement),
    );
    if (!taken) {
      if (host !== -1) after = host + 1;
      continue;
    }
    const addsDefault = taken.names.some((name) => name.form === "default");
    if (host !== -1 && !(addsDefault && result[host].names.some((n) => n.form === "default"))) {
      result[host] = {
        ...result[host],
        names: [...result[host].names, ...taken.names],
        changed: true,
      };
      after = host + 1;
    } else {
      result.splice(after, 0, taken);
      after += 1;
    }
  }
  if (
    result.some(
      (s) => s.typeOnly && s.names.length > 1 && s.names.some((n) => n.form === "default"),
    )
  )
    return "a type-only import can't take a default and names together";

  const merged = bindings(result);
  if (
    !merged ||
    merged.size !== keep.size ||
    [...keep].some(([key, value]) => merged.get(key) !== value)
  )
    return "the merged imports don't add up";
  return result;
}

/** Widens a hunk that starts or ends inside a statement with the plain lines around it. */
function widen(before, hunk, after) {
  const sides = (head, tail) =>
    ["base", "ours", "theirs"].map((side) => parseImports([...head, ...hunk[side], ...tail]));
  const openers = [0];
  for (let taken = 1; taken <= before.length; taken += 1) {
    const line = before[before.length - taken];
    if (/^import\b/.test(line)) {
      openers.push(taken);
      break;
    }
    if (!/^\s+[\w$ ]+,$/.test(line)) break;
  }
  const closers = [0];
  for (let taken = 1; taken <= after.length; taken += 1) {
    const line = after[taken - 1];
    if (/^\} from "[^"]*";$/.test(line)) {
      closers.push(taken);
      break;
    }
    if (!/^\s+[\w$ ]+,$/.test(line)) break;
  }
  for (const head of openers) {
    for (const tail of closers) {
      const parsed = sides(before.slice(before.length - head), after.slice(0, tail));
      if (parsed.every(Boolean)) return { head, tail, parsed };
    }
  }
  return undefined;
}

let settledTotal = 0;
let leftTotal = 0;
for (const path of paths) {
  if (!NodeFS.existsSync(path)) continue;
  const parts = parseMarkers(NodeFS.readFileSync(path, "utf8").split("\n"));
  if (!parts) {
    process.stdout.write(`${path}: skipped, its conflict markers don't pair up\n`);
    continue;
  }
  const hunks = parts.filter((part) => part.raw);
  if (hunks.length === 0) continue;
  for (let index = 1; index < parts.length; index += 2) {
    const hunk = parts[index];
    if (hunk.base === undefined) continue;
    const wide = widen(parts[index - 1].plain, hunk, parts[index + 1].plain);
    if (!wide) continue;
    const merged = mergeImports(...wide.parsed);
    if (typeof merged === "string") hunk.failed = merged;
    else Object.assign(hunk, { merged, wide });
  }

  // A name may be bound once in the whole file. Names bound in plain text or in a hunk that stays
  // conflicted (on either side) count, since moving an import between hunks is how doubles appear.
  const importsIn = (lines) =>
    [...lines.join("\n").matchAll(/^import\b[^;]*;/gm)].flatMap(([text]) =>
      keysOf(parseImports([text]) ?? []),
    );
  let changed = true;
  while (changed) {
    changed = false;
    const seen = new Map();
    const count = (key, owner) => seen.set(key, (seen.get(key) ?? new Set()).add(owner));
    parts.forEach((part, index) => {
      if (part.merged) for (const key of keysOf(part.merged)) count(key, index);
      else if (part.raw)
        for (const side of ["ours", "theirs"])
          for (const key of importsIn(part[side])) count(key, index);
      else {
        const start = parts[index - 1]?.merged ? parts[index - 1].wide.tail : 0;
        const end = part.plain.length - (parts[index + 1]?.merged ? parts[index + 1].wide.head : 0);
        for (const key of importsIn(part.plain.slice(start, Math.max(start, end))))
          count(key, index);
      }
    });
    for (const hunk of hunks) {
      if (!hunk.merged) continue;
      const twice = keysOf(hunk.merged).find((key) => seen.get(key).size > 1);
      if (twice === undefined) continue;
      hunk.failed = `${twice} is imported elsewhere in the file too`;
      hunk.merged = undefined;
      changed = true;
    }
  }

  const settled = hunks.filter((hunk) => hunk.merged);
  const noBase = hunks.filter((hunk) => hunk.base === undefined).length;
  if (noBase > 0)
    process.stdout.write(
      `${path}: ${noBase} hunk(s) have no base; if nothing in the file is resolved yet, rebuild them with: git checkout --conflict=diff3 -- ${path}\n`,
    );
  for (const hunk of hunks)
    if (hunk.failed) process.stdout.write(`${path}: left a hunk of imports: ${hunk.failed}\n`);
  leftTotal += hunks.length - settled.length;
  if (settled.length === 0) continue;
  settledTotal += settled.length;

  const output = [];
  let skip = 0;
  parts.forEach((part, index) => {
    if (part.plain) {
      const next = parts[index + 1];
      const end = part.plain.length - (next?.merged ? next.wide.head : 0);
      output.push(...part.plain.slice(skip, end));
      skip = 0;
    } else if (part.merged) {
      const blank = (lines) => lines.length > 0 && lines.at(-1).trim() === "";
      output.push(...part.merged.flatMap((statement) => render(statement).split("\n")));
      if (part.wide.tail === 0 && (blank(part.ours) || blank(part.theirs))) output.push("");
      skip = part.wide.tail;
    } else output.push(...part.raw);
  });
  const text = output.join("\n");
  process.stdout.write(
    `${path}: settled ${settled.length} of ${hunks.length}${settled.length === hunks.length ? ", staged" : ""}\n`,
  );
  const unbound = new Set();
  for (const hunk of settled) {
    const [was, left, right] = hunk.wide.parsed.map(bindings);
    const now = bindings(hunk.merged);
    for (const key of new Set([...was.keys(), ...left.keys(), ...right.keys()])) {
      const forkOnly = right.get(key) !== was.get(key) && left.get(key) === was.get(key);
      if (forkOnly) process.stdout.write(`   fork ${now.has(key) ? "+" : "-"} ${key}\n`);
      const name = key.replaceAll("$", "\\$");
      if (now.has(key) || !/^[\w$]+$/.test(key)) continue;
      if (new RegExp(`(?<![\\w$.])${name}(?![\\w$])`).test(text.replace(/^import\b[^;]*;/gm, "")))
        unbound.add(key);
    }
  }
  if (unbound.size > 0)
    process.stdout.write(
      `   no longer imported in these hunks but still named in the file${settled.length < hunks.length ? ", perhaps only in its open hunks" : ""}: ${[...unbound].join(", ")}\n`,
    );
  if (dryRun) continue;
  NodeFS.writeFileSync(path, text);
  if (settled.length === hunks.length) git("add", "--", path);
}
process.stdout.write(
  `${settledTotal} hunk(s) settled${dryRun ? " (dry run)" : ""}, ${leftTotal} left in the files read\n`,
);
