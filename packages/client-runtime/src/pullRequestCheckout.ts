import type { GitPreparePullRequestThreadResult } from "@t3tools/contracts";
import { type M, mFallback, msg, select } from "gt-i18n";

/** What to tell the user about a pull request's branch before a VM starts on it, if anything. */
export function resolvePullRequestCheckoutNotice(
  prepared: Pick<
    GitPreparePullRequestThreadResult,
    "branch" | "branchHeldByWorktree" | "isOnPullRequestHead"
  >,
  term: "mr" | "cr" | "pr",
  resolve: M = mFallback,
): { readonly title: string; readonly description: string } | null {
  const heldBy = prepared.branchHeldByWorktree;
  if (heldBy === undefined && prepared.isOnPullRequestHead) return null;
  const offHead = prepared.isOnPullRequestHead
    ? null
    : resolve(
        msg`This checkout could not be confirmed at the ${select(
          { term },
          { mr: "merge request", cr: "change request", other: "pull request" },
        )}'s latest commit, so its code may differ. T3 Code leaves a branch where it is when it has work of its own or is checked out in a folder.`,
      );
  if (heldBy === undefined) {
    return {
      title: resolve(msg("Checked out, but not confirmed on the latest commit")),
      description: offHead ?? "",
    };
  }
  const held = resolve(
    msg`${{ branch: prepared.branch }} is checked out in ${{ path: heldBy }}, so the VM can't push to it. Switch that worktree to another branch, or remove it if you no longer need it.`,
  );
  return {
    title: resolve(msg("Another worktree holds this branch")),
    description: offHead === null ? held : `${held} ${offHead}`,
  };
}
