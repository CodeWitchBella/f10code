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
  resolveWorktreeStartsVmNote,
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
  /** "VM threads only": the current checkout can't be chosen and a new worktree starts a VM thread. */
  hostWorkspacesRefused: boolean;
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
  hostWorkspacesRefused,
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
  const offersVmCheckout = vmOption !== null && activeWorktreePath === null;
  const vmLabel = (locked: boolean) =>
    !locked && effectiveEnvMode === "local"
      ? resolveVmCheckoutWorkspaceLabel(m)
      : resolveVmWorkspaceLabel(locked, m);
  const envModeItems = [
    {
      value: "local",
      label: resolveCurrentWorkspaceLabel(activeWorktreePath, m),
    },
    { value: "worktree", label: resolveEnvModeLabel("worktree", m) },
    ...(vmOption ? [{ value: "vm", label: resolveVmWorkspaceLabel(false, m) }] : []),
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
        {vmSelected ? (
          <BoxIcon className="size-3" />
        ) : activeWorktreePath ? (
          <FolderGitIcon className="size-3" />
        ) : effectiveEnvMode === "worktree" ? (
          <FolderGit2Icon className="size-3" />
        ) : (
          <FolderIcon className="size-3" />
        )}
        <ComposerContextLabel>
          {vmSelected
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
          vmSelected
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
      value={workspaceChoiceOf(vmSelected, effectiveEnvMode)}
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
            {vmSelected
              ? vmLabel(false)
              : effectiveEnvMode === "worktree"
                ? resolveEnvModeLabel("worktree", m)
                : resolveCurrentWorkspaceLabel(activeWorktreePath, m)}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {vmSelected ? (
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
          showPreviousWorktree || vmOption?.note || hostWorkspacesRefused
            ? "w-[min(21rem,calc(100vw-2rem))]"
            : undefined
        }
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Workspace</T>
          </SelectGroupLabel>
          <SelectItem value="local" disabled={hostWorkspacesRefused}>
            <span className="inline-flex items-center gap-1.5">
              {activeWorktreePath ? (
                <FolderGitIcon className="size-3" />
              ) : (
                <FolderIcon className="size-3" />
              )}
              {resolveCurrentWorkspaceLabel(activeWorktreePath, m)}
            </span>
          </SelectItem>
          <SelectItem value="worktree">
            <WorkspaceItemContent
              icon={FolderGit2Icon}
              label={resolveEnvModeLabel("worktree", m)}
              note={hostWorkspacesRefused ? resolveWorktreeStartsVmNote(m) : null}
            />
          </SelectItem>
          {vmOption ? (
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
