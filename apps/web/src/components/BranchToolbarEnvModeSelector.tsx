import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { BoxIcon, FolderGitIcon, FolderIcon } from "lucide-react";
import { memo, type MouseEvent as ReactMouseEvent } from "react";
import { T, useGT, useMessages } from "gt-react";

import {
  resolveHostWorkspaceLabel,
  resolveWorkspaceLabel,
  type EnvMode,
} from "./BranchToolbar.logic";
import { WorkspaceItemContent } from "./WorkspaceItemContent";
import type { VmWorkspaceOption } from "./vmIsolation.logic";
import { useComposerMenuProps } from "./chat/composerEventScope";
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

const ENV_MODES: ReadonlyArray<EnvMode> = ["worktree", "local"];

interface BranchToolbarEnvModeSelectorProps {
  forceNewWorktree?: boolean;
  envLocked: boolean;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onEnvModeChange: (mode: EnvMode) => void;
  /** An old thread that ran on the host: it can only be read. */
  hostThread?: boolean;
  vmOption: VmWorkspaceOption | null;
}

export const BranchToolbarEnvModeSelector = memo(function BranchToolbarEnvModeSelector({
  forceNewWorktree = false,
  envLocked,
  effectiveEnvMode,
  activeWorktreePath,
  onEnvModeChange,
  hostThread = false,
  vmOption,
}: BranchToolbarEnvModeSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.workspace",
  );
  const note = vmOption?.note ?? null;
  const label = hostThread
    ? resolveHostWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)
    : resolveWorkspaceLabel({ started: envLocked, envMode: effectiveEnvMode }, m);
  const WorkspaceIcon = !hostThread ? BoxIcon : activeWorktreePath ? FolderGitIcon : FolderIcon;
  const envModeItems = ENV_MODES.map((envMode) => ({
    value: envMode,
    label: resolveWorkspaceLabel({ started: false, envMode }, m),
  }));

  const stopContextMenuMouseDown = (event: ReactMouseEvent) => {
    if (event.button !== 0 || event.ctrlKey) {
      event.stopPropagation();
    }
  };

  if (envLocked || forceNewWorktree || hostThread) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        <WorkspaceIcon className="size-3" />
        <ComposerContextLabel>
          <bdi dir="ltr">{label}</bdi>
        </ComposerContextLabel>
      </span>
    );

    return (
      <SharedTooltipTrigger
        render={lockedRow}
        label={
          hostThread && activeWorktreePath ? (
            <bdi dir="ltr">{activeWorktreePath}</bdi>
          ) : hostThread ? (
            label
          ) : (
            (note ?? label)
          )
        }
      />
    );
  }

  return (
    <Select
      modal={false}
      value={effectiveEnvMode}
      onValueChange={(value: string | null) => onEnvModeChange(value as EnvMode)}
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
            {label}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        <WorkspaceIcon className="size-3" />
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        {...composerFloatingLayerProps}
        className={note ? "w-[min(21rem,calc(100vw-2rem))]" : undefined}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Workspace</T>
          </SelectGroupLabel>
          {envModeItems.map((item) => (
            <SelectItem
              key={item.value}
              value={item.value}
              disabled={(vmOption?.disabledReason ?? null) !== null}
            >
              <WorkspaceItemContent icon={BoxIcon} label={item.label} note={note} />
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
