import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { BoxIcon, FolderGit2Icon, FolderGitIcon, FolderIcon } from "lucide-react";
import { memo, type MouseEvent as ReactMouseEvent } from "react";
import { T, useGT, useMessages } from "gt-react";

import {
  resolveCurrentWorkspaceLabel,
  resolveEnvModeLabel,
  resolveLockedWorkspaceLabel,
  resolveVmCheckoutWorkspaceLabel,
  resolveVmWorkspaceLabel,
  workspaceChoiceOf,
  type EnvMode,
  type WorkspaceChoice,
} from "./BranchToolbar.logic";
import { WorkspaceItemContent } from "./WorkspaceItemContent";
import type { VmWorkspaceOption } from "./vmIsolation.logic";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { PreviousWorktreeItemContent } from "./PreviousWorktreeItemContent";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectValue,
} from "./ui/select";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const PREVIOUS_WORKTREE_SELECT_VALUE = "previous-worktree";

interface BranchToolbarEnvModeSelectorProps {
  forceNewWorktree?: boolean;
  envLocked: boolean;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onEnvModeChange: (mode: WorkspaceChoice) => void;
  vmSelected: boolean;
  vmOption: VmWorkspaceOption | null;
  /** The server runs every launch in a VM, so the host choices show as their VM forms. */
  vmOnly?: boolean;
  previousWorktreeLabel?: string | null;
  previousWorktreeBranch?: string | null;
  onUsePreviousWorktree?: () => void;
}

export const BranchToolbarEnvModeSelector = memo(function BranchToolbarEnvModeSelector({
  forceNewWorktree = false,
  envLocked,
  effectiveEnvMode,
  activeWorktreePath,
  onEnvModeChange,
  vmSelected,
  vmOption,
  vmOnly = false,
  previousWorktreeLabel,
  previousWorktreeBranch = null,
  onUsePreviousWorktree,
}: BranchToolbarEnvModeSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.workspace",
  );
  const showPreviousWorktree = Boolean(previousWorktreeLabel && onUsePreviousWorktree);
  // A VM on the checkout runs in the project folder; an existing worktree has its own checkout.
  const offersVmCheckout = vmOption !== null && !vmOnly && activeWorktreePath === null;
  const showsVm = vmSelected || vmOnly;
  // A server that runs only VM threads starts both choices as VMs, so the VM's reason disables both.
  const vmOnlyNote = vmOnly ? (vmOption?.note ?? null) : null;
  const vmOnlyDisabled = vmOnly && (vmOption?.disabledReason ?? null) !== null;
  const localLabel = vmOnly
    ? resolveVmCheckoutWorkspaceLabel(m)
    : resolveCurrentWorkspaceLabel(activeWorktreePath, m);
  const worktreeLabel = vmOnly
    ? resolveVmWorkspaceLabel(false, m)
    : resolveEnvModeLabel("worktree", m);
  const vmLabel = (locked: boolean) =>
    !locked && effectiveEnvMode === "local"
      ? resolveVmCheckoutWorkspaceLabel(m)
      : resolveVmWorkspaceLabel(locked, m);
  const envModeItems = [
    { value: "local", label: localLabel },
    { value: "worktree", label: worktreeLabel },
    ...(vmOption && !vmOnly ? [{ value: "vm", label: resolveVmWorkspaceLabel(false, m) }] : []),
    ...(offersVmCheckout
      ? [{ value: "vm-checkout", label: resolveVmCheckoutWorkspaceLabel(m) }]
      : []),
    ...(showPreviousWorktree && previousWorktreeLabel
      ? [{ value: PREVIOUS_WORKTREE_SELECT_VALUE, label: previousWorktreeLabel }]
      : []),
  ];

  const stopContextMenuMouseDown = (event: ReactMouseEvent) => {
    if (event.button !== 0 || event.ctrlKey) {
      event.stopPropagation();
    }
  };

  if (envLocked || forceNewWorktree) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        {showsVm ? (
          <BoxIcon className="size-3" />
        ) : activeWorktreePath ? (
          <FolderGitIcon className="size-3" />
        ) : effectiveEnvMode === "worktree" ? (
          <FolderGit2Icon className="size-3" />
        ) : (
          <FolderIcon className="size-3" />
        )}
        <ComposerContextLabel>
          {showsVm
            ? vmLabel(envLocked)
            : forceNewWorktree
              ? resolveEnvModeLabel("worktree", m)
              : resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)}
        </ComposerContextLabel>
      </span>
    );

    return (
      <SharedTooltipTrigger
        render={lockedRow}
        label={
          showsVm
            ? (vmOption?.note ?? vmLabel(envLocked))
            : forceNewWorktree
              ? gt`Each model starts in its own worktree.`
              : (activeWorktreePath ??
                resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m))
        }
      />
    );
  }

  return (
    <Select
      modal={false}
      value={workspaceChoiceOf(vmSelected && !vmOnly, effectiveEnvMode)}
      onValueChange={(value: string | null) => {
        if (value === PREVIOUS_WORKTREE_SELECT_VALUE) {
          onUsePreviousWorktree?.();
          return;
        }
        onEnvModeChange(value as WorkspaceChoice);
      }}
      items={envModeItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 shrink"
            aria-label={gt`Workspace`}
            data-composer-shortcut="composer.workspace"
            data-composer-context-control
            onMouseDownCapture={stopContextMenuMouseDown}
          />
        }
        label={
          <>
            {showsVm
              ? vmLabel(false)
              : effectiveEnvMode === "worktree"
                ? resolveEnvModeLabel("worktree", m)
                : resolveCurrentWorkspaceLabel(activeWorktreePath, m)}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {showsVm ? (
          <BoxIcon className="size-3" />
        ) : effectiveEnvMode === "worktree" ? (
          <FolderGit2Icon className="size-3" />
        ) : activeWorktreePath ? (
          <FolderGitIcon className="size-3" />
        ) : (
          <FolderIcon className="size-3" />
        )}
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        {...composerFloatingLayerProps}
        className={
          showPreviousWorktree || vmOption?.note ? "w-[min(21rem,calc(100vw-2rem))]" : undefined
        }
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Workspace</T>
          </SelectGroupLabel>
          <SelectItem value="local" disabled={vmOnlyDisabled}>
            {vmOnly ? (
              <WorkspaceItemContent icon={BoxIcon} label={localLabel} note={vmOnlyNote} />
            ) : (
              <span className="inline-flex items-center gap-1.5">
                {activeWorktreePath ? (
                  <FolderGitIcon className="size-3" />
                ) : (
                  <FolderIcon className="size-3" />
                )}
                {localLabel}
              </span>
            )}
          </SelectItem>
          <SelectItem value="worktree" disabled={vmOnlyDisabled}>
            <WorkspaceItemContent
              icon={vmOnly ? BoxIcon : FolderGit2Icon}
              label={worktreeLabel}
              note={vmOnlyNote}
            />
          </SelectItem>
          {vmOption && !vmOnly ? (
            <SelectItem value="vm" disabled={vmOption.disabledReason !== null}>
              <WorkspaceItemContent
                icon={BoxIcon}
                label={resolveVmWorkspaceLabel(false, m)}
                note={vmOption.note}
              />
            </SelectItem>
          ) : null}
          {offersVmCheckout ? (
            <SelectItem value="vm-checkout" disabled={vmOption.disabledReason !== null}>
              <WorkspaceItemContent
                icon={BoxIcon}
                label={resolveVmCheckoutWorkspaceLabel(m)}
                note={vmOption.note}
              />
            </SelectItem>
          ) : null}
          {showPreviousWorktree && previousWorktreeLabel ? (
            <SelectItem value={PREVIOUS_WORKTREE_SELECT_VALUE}>
              <PreviousWorktreeItemContent branch={previousWorktreeBranch} />
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
