import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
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

export function systemNoticeText(item: SystemNotice, resolve: M): string {
  const missing = item.vmSetupMissing;
  if (missing === undefined) return item.message;
  const next =
    missing.madeLater === true
      ? resolve(msg("A later boot got it."))
      : resolve(msg("It's tried again the next time the VM boots."));
  return `${setupMissingText(missing, resolve)} ${next}`;
}
