import type { GitPreparePullRequestThreadResult } from "@t3tools/contracts/git";
import { type M, mSource, msg, select } from "gt-i18n";

/** What to tell the user about a pull request's branch before a VM starts on it, if anything. */
export function resolvePullRequestCheckoutNotice(
  prepared: Pick<GitPreparePullRequestThreadResult, "isOnPullRequestHead">,
  term: "mr" | "cr" | "pr",
  resolve: M = mSource,
): { readonly title: string; readonly description: string } | null {
  if (prepared.isOnPullRequestHead) return null;
  return {
    title: resolve(msg("Checked out, but not confirmed on the latest commit")),
    description: resolve(
      msg`The VM works on the branch as it is on the remote. That isn't the ${select(
        { term },
        { mr: "merge request", cr: "change request", other: "pull request" },
      )}'s latest commit, so its code may differ.`,
    ),
  };
}
