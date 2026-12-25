import { trimAsciiWhitespace } from "@t3tools/contracts";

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
  // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
  const blockedNames = new Set(branches);
  for (const branch of branches) {
    const segments = branch.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      blockedNames.add(segments.slice(0, index).join("/"));
    }
  }
  // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
  const segments = requestedBranch.split("/");
  const blockedByParent = segments.some(
    (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
  );
  const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
  if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
  // Recurring tasks reuse one name on every run, so no fixed cap; a free suffix exists within
  // `blockedNames.size + 1` tries.
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${desiredBranch}-${suffix}`;
    if (!blockedNames.has(candidate.toLowerCase())) return candidate;
  }
}
