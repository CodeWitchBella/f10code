import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg, type M } from "gt-i18n";

type SystemNotice = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>;
type SetupMissing = NonNullable<SystemNotice["vmSetupMissing"]>;

function setupMissingText(missing: SetupMissing, resolve: M): string {
  switch (missing.reason) {
    case "repository-unavailable":
      return resolve(
        msg("The VM started without the project's setup: the repository couldn't be read."),
      );
    case "branch-missing":
      return resolve(
        msg("The VM started without the project's setup: the thread's branch wasn't found."),
      );
    case "file-invalid":
      return resolve(
        msg("The VM started without the project's setup: its .f10code.yaml has an error."),
      );
    case "script-failed":
      return missing.exitCode === undefined
        ? resolve(msg("The VM started without the project's setup: the setup script failed."))
        : resolve(
            msg`The VM started without the project's setup: the setup script failed (exit code ${{ exitCode: missing.exitCode }}).`,
          );
    case "timed-out":
      return resolve(
        msg("The VM started without the project's setup: the setup script took too long."),
      );
    case "other":
      return resolve(msg("The VM started without the project's setup, which couldn't be made."));
  }
}

function worktreeKeptText(kept: NonNullable<SystemNotice["vmWorktreeKept"]>, resolve: M): string {
  const { title, path } = kept;
  const why = {
    changes: msg`The folder of the deleted thread "${{ title }}" is still in this VM, because it has changes that aren't committed: ${{ path }}`,
    commits: msg`The folder of the deleted thread "${{ title }}" is still in this VM, because it has commits that are on no branch: ${{ path }}`,
    "in-progress": msg`The folder of the deleted thread "${{ title }}" is still in this VM, because a rebase, merge or similar hasn't ended there: ${{ path }}`,
    worktree: msg`The folder of the deleted thread "${{ title }}" is still in this VM, because another Git worktree is inside it: ${{ path }}`,
    other: msg`The folder of the deleted thread "${{ title }}" is still in this VM, because it couldn't be removed: ${{ path }}`,
  }[kept.reason];
  // The transcript cuts a notice to its first words until it's opened.
  return `${resolve(msg("A deleted thread's work is still in this VM."))}\n${resolve(why)}\n${resolve(
    msg`To get the work, open a terminal in this thread and run "cd ${{ path }}". To delete it instead, run "git worktree remove -f -f ${{ path }}".`,
  )}`;
}

export function systemNoticeText(item: SystemNotice, resolve: M): string {
  if (item.vmWorktreeKept !== undefined) return worktreeKeptText(item.vmWorktreeKept, resolve);
  if (item.vmFreshStart !== undefined) {
    return item.vmFreshStart.cause === "update"
      ? resolve(msg("The VM started fresh after an update. What was running in it has ended."))
      : resolve(msg("The VM started fresh instead of resuming. What was running in it has ended."));
  }
  const missing = item.vmSetupMissing;
  if (missing === undefined) return item.message;
  const next =
    missing.madeLater === true
      ? resolve(msg("A later boot got it."))
      : resolve(msg("It's tried again the next time the VM boots."));
  return `${setupMissingText(missing, resolve)} ${next}`;
}
