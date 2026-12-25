import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, GitBranchIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { ComposerControl } from "./ComposerControl";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

/** The branch recorded for a started VM thread, which can't pick another. Clicking copies it. */
export function VmThreadBranch({
  branch,
  displayMode,
}: {
  branch: string;
  displayMode: "toolbar" | "panel";
}) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: () => toastManager.add({ type: "error", title: m(msg("Failed to copy branch name")) }),
  });
  const Icon = isCopied ? CheckIcon : GitBranchIcon;
  const isPanel = displayMode === "panel";
  const controlProps = {
    "aria-label": gt`Branch: ${{ branch }}`,
    onClick: () => copyToClipboard(branch, undefined),
  };
  return (
    <SharedTooltipTrigger
      label={isCopied ? gt`Copied` : gt`Copy branch name`}
      render={
        isPanel ? (
          <ThreadDetailsControl part="row" {...controlProps} />
        ) : (
          <ComposerControl
            size="xs"
            className="ml-auto min-w-0"
            data-composer-context-control
            {...controlProps}
          />
        )
      }
    >
      <Icon aria-hidden className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"} />
      <ComposerContextLabel displayMode={displayMode}>
        <MiddleTruncate value={branch} variant="cap-aligned" className="w-full" aria-hidden />
      </ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
