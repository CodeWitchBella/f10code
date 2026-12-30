import {
  F10_PROJECT_FILE_MAX_SIZE,
  F10_PROJECT_FILE_NAME,
  F10_PROJECT_FILE_SCHEMA_URL,
  F10ProjectFile,
  type F10ProjectVmSetup,
} from "@t3tools/contracts/f10ProjectFile";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  type Pair,
  parseDocument,
  stringify,
  visit,
} from "yaml";

const MAX_PROBLEM_LENGTH = 300;
const decodeFile = Schema.decodeUnknownResult(F10ProjectFile, { onExcessProperty: "error" });
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** What is wrong, for the user. It can quote the file, which is anyone's who can push a branch. */
const problemAt = (text: string, offset: number | undefined, what: string) => {
  const quoted = what.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const reason =
    quoted.length > MAX_PROBLEM_LENGTH ? `${quoted.slice(0, MAX_PROBLEM_LENGTH)}…` : quoted;
  if (offset === undefined) return reason;
  const before = text.slice(0, offset).split("\n");
  return `Line ${before.length}, column ${(before.at(-1)?.length ?? 0) + 1}: ${reason}`;
};

const HOW_TO_QUOTE = "Put a pattern that starts with * or ! in quotes.";

/** The first thing the schema can't see, or that would make `toJS` slow or lossy. */
const problemInNodes = (document: Document.Parsed) => {
  let problem: { readonly offset: number | undefined; readonly what: string } | undefined;
  visit(document, {
    Node: (_, node) => {
      if (!isAlias(node)) return undefined;
      problem = { offset: node.range?.[0], what: `Aliases aren't supported. ${HOW_TO_QUOTE}` };
      return visit.BREAK;
    },
    Map: (_, map) => {
      const seen = new Set<unknown>();
      for (const { key } of map.items) {
        const offset = isNode(key) ? key.range?.[0] : undefined;
        if (!isScalar(key) || typeof key.value !== "string") {
          problem = { offset, what: "A key must be text." };
        } else if (seen.has(key.value)) {
          problem = { offset, what: `The key "${key.value}" is there twice.` };
        }
        if (problem !== undefined) return visit.BREAK;
        seen.add(isScalar(key) ? key.value : key);
      }
      return undefined;
    },
  });
  return problem;
};

const readDocument = (text: string) => {
  if (new TextEncoder().encode(text).length > F10_PROJECT_FILE_MAX_SIZE) {
    return Result.fail(`The file is larger than ${F10_PROJECT_FILE_MAX_SIZE / 1024} KiB.`);
  }
  // Both options are quadratic: a hostile file takes seconds with either. `problemInNodes` finds
  // duplicate keys instead, and only the first error gets a position.
  const document = parseDocument(text, {
    schema: "core",
    uniqueKeys: false,
    prettyErrors: false,
  });
  // A warning is an unknown tag: `- !x` would read as an empty string.
  const [error] = document.errors;
  const [warning] = document.warnings;
  if (error !== undefined) return Result.fail(problemAt(text, error.pos[0], error.message));
  if (warning !== undefined) {
    return Result.fail(problemAt(text, warning.pos[0], `Tags aren't supported. ${HOW_TO_QUOTE}`));
  }
  const problem = problemInNodes(document);
  return problem === undefined
    ? Result.succeed(document)
    : Result.fail(problemAt(text, problem.offset, problem.what));
};

const pairAt = (document: Document.Parsed, path: ReadonlyArray<PropertyKey>) => {
  const parent = document.getIn(path.slice(0, -1), true);
  return isMap(parent)
    ? parent.items.find(({ key }) => isScalar(key) && key.value === path.at(-1))
    : undefined;
};

/** The offset of what `path` names, or of the nearest thing around it that is there. */
const offsetOf = (document: Document.Parsed, path: ReadonlyArray<PropertyKey>): number => {
  const key = pairAt(document, path)?.key;
  if (isNode(key) && key.range) return key.range[0];
  const node = document.getIn(path, true);
  if (isNode(node) && node.range) return node.range[0];
  return path.length === 0 ? 0 : offsetOf(document, path.slice(0, -1));
};

/**
 * Reads a `.f10code.yaml`, which a pull request's branch chooses: a bounded size, no aliases or
 * tags, no unknown keys. The failure says what is wrong and where, for the user.
 */
export const parseF10ProjectFile = (text: string): Result.Result<F10ProjectFile, string> =>
  Result.flatMap(readDocument(text), (document) =>
    Result.mapError(decodeFile(document.toJS() ?? {}), (error) => {
      const [issue] = formatIssue(error.issue).issues;
      const path = (issue?.path ?? []).map((part) => (typeof part === "object" ? part.key : part));
      const where = path.length === 0 ? "" : ` at ${path.join(".")}`;
      return problemAt(text, offsetOf(document, path), `${issue?.message ?? "Invalid"}${where}`);
    }),
  );

/** The JSON Schema that editors use. `vm-fork/site` publishes it at `F10_PROJECT_FILE_SCHEMA_URL`. */
export function buildF10ProjectFileJsonSchema(): Record<string, unknown> {
  const { schema, definitions } = Schema.toJsonSchemaDocument(F10ProjectFile, {
    onExcessProperty: "error",
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: F10_PROJECT_FILE_SCHEMA_URL,
    ...schema,
    ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions }),
  };
}

// The parser gives back what a file can hold: `yaml` writes a line that ends in spaces or a
// carriage return as one long quoted string.
const writable = ({ copy, run }: F10ProjectVmSetup): F10ProjectVmSetup => ({
  ...(copy === undefined || copy.length === 0 ? {} : { copy }),
  run: `${run
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()}\n`,
});

/** A setup as it stands in the file. */
export const f10VmSetupSection = (vmSetup: F10ProjectVmSetup): string =>
  stringify({ vmSetup: writable(vmSetup) }, { lineWidth: 0 });

/**
 * `text` with `vmSetup` as its section and everything else as it was, byte for byte; comments
 * inside the old section go. Refuses a file it can't read or can't change that way. For a new file,
 * `text` is "".
 */
export const replaceF10VmSetup = (
  text: string,
  vmSetup: F10ProjectVmSetup,
): Result.Result<string, string> =>
  Result.gen(function* () {
    const before = yield* parseF10ProjectFile(text);
    const document = yield* readDocument(text);
    const root = document.contents;
    if (root !== null && (!isMap(root) || root.flow === true)) {
      return yield* Result.fail("The file's keys must be on lines of their own.");
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const section = f10VmSetupSection(vmSetup).replaceAll("\n", eol);
    const old = pairAt(document, ["vmSetup"]) as Pair | undefined;
    let next: string;
    if (old === undefined) {
      const start =
        text === ""
          ? `# yaml-language-server: $schema=${F10_PROJECT_FILE_SCHEMA_URL}${eol}`
          : text.endsWith("\n")
            ? text
            : `${text}${eol}`;
      next = `${start}${section}`;
    } else {
      const start = offsetOf(document, ["vmSetup"]);
      const keyEnd = (isNode(old.key) ? old.key.range?.[1] : undefined) ?? start;
      let end = (isNode(old.value) ? old.value.range?.[1] : undefined) ?? keyEnd;
      if (text[end - 1] !== "\n" || end <= keyEnd) {
        const lineEnd = text.indexOf("\n", end);
        end = lineEnd < 0 ? text.length : lineEnd + 1;
      }
      // After a comment inside a list, the parser counts comments that are no longer in it to the list.
      const lines = text.slice(keyEnd, end).match(/[^\n]*\n|[^\n]+$/gu) ?? [];
      const last = lines.findLastIndex((line) => !line.startsWith("#") && line.trim() !== "");
      const trailing = lines.slice(Math.max(last, 0) + 1);
      if (trailing.some((line) => line.startsWith("#"))) end -= trailing.join("").length;
      next = `${text.slice(0, start)}${section}${text.slice(end)}`;
    }
    const after = Result.getOrUndefined(parseF10ProjectFile(next));
    const wanted = writable(vmSetup);
    const expected = { ...before, vmSetup: { ...wanted, run: wanted.run.trim() } };
    return Equal.equals(after, expected)
      ? next
      : yield* Result.fail(`${F10_PROJECT_FILE_NAME} can't be changed safely.`);
  });
