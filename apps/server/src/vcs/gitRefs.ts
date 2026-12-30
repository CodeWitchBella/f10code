import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";

// `--short` and `--abbrev-ref` print `heads/<name>` when a tag shares the branch's name, so
// branch reads take the full ref and strip the prefix themselves.
export function branchNameFromHeadRef(value: string): string | null {
  const ref = trimAsciiWhitespace(value);
  return ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length
    ? ref.slice("refs/heads/".length)
    : null;
}

/** The requested name, or the nearest one that no taken name rules out. */
export function availableBranchName(taken: Iterable<string>, requestedBranch: string): string {
  // Reserve case variants too: loose refs can live on case-insensitive filesystems.
  const branches = new Set(Array.from(taken, (name) => name.toLowerCase()));
  // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
  const segments = requestedBranch.split("/");
  const blockedByParent = segments.some(
    (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
  );
  const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
  // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name. Every
  // candidate has as many slashes as the desired name, so only that ancestor of each branch counts:
  // names come from remotes and guests, and one can have hundreds of thousands of ancestors.
  const slashes = blockedByParent ? 0 : segments.length - 1;
  const blockedNames = new Set(Array.from(branches, (name) => ancestorWithSlashes(name, slashes)));
  if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
  // Recurring tasks reuse one name on every run, so no fixed cap; a free suffix exists within
  // `blockedNames.size + 1` tries.
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${desiredBranch}-${suffix}`;
    if (!blockedNames.has(candidate.toLowerCase())) return candidate;
  }
}

/** The name up to its slash number `slashes + 1`: the name itself when it has fewer. */
function ancestorWithSlashes(name: string, slashes: number): string {
  let end = -1;
  for (let index = 0; index <= slashes; index += 1) {
    end = name.indexOf("/", end + 1);
    if (end === -1) return name;
  }
  return name.slice(0, end);
}
