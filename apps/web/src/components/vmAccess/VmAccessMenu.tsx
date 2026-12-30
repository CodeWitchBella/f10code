import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { vmAccessChanged } from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { GlobeLockIcon } from "lucide-react";
import { use, useRef } from "react";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useClientSettings } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import { readProject, useQuietThreadProjection } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { draftLaunchingAtom } from "../chat/chatViewSend";
import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "../chat/ComposerControl";
import { useComposerMenuProps } from "../chat/composerEventScope";
import { useComposerMenuState } from "../chat/useComposerMenuState";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { VmAccessTarget } from "./useVmAccess";
import { VmAccessPanel } from "./VmAccessPanel";

/** A new thread's access, in the strip under its composer. The draft keeps the choices. */
export function DraftVmAccessMenu({
  draftId,
  environmentId,
  projectId,
}: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const change = useComposerDraftStore((store) => store.getDraftSession(draftId)?.vmAccess);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  return (
    <ComposerVmAccessMenu
      strip
      size="xs"
      disabled={useAtomValue(draftLaunchingAtom(draftId))}
      hidden={use(HiddenThreadContext)}
      changed={change !== undefined}
      target={{
        kind: "draft",
        environmentId,
        projectId,
        change,
        onChange: (next) => setDraftThreadContext(draftId, { vmAccess: next ?? null }),
      }}
    />
  );
}

/** A thread's access, in its composer; nothing for a thread without a VM. */
export function ThreadVmAccessMenu({
  threadRef,
  size,
  hidden,
  onlyChanged,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly size: ComposerControlSize;
  readonly hidden: boolean;
  /** Leaves out the button while the thread follows its project. */
  readonly onlyChanged: boolean;
}) {
  const thread = useQuietThreadProjection(threadRef)?.projection.thread;
  if (thread?.isolation !== "vm") return null;
  const changed = vmAccessChanged(thread);
  if (onlyChanged && changed === false) return null;
  return (
    <ComposerVmAccessMenu
      size={size}
      hidden={hidden}
      changed={changed === true}
      target={{
        kind: "thread",
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        changed,
        projectId: thread.projectId,
      }}
    />
  );
}

function ComposerVmAccessMenu({
  target,
  changed,
  hidden,
  size,
  strip = false,
  disabled = false,
}: {
  readonly target: VmAccessTarget;
  readonly changed: boolean;
  readonly hidden: boolean;
  readonly size: ComposerControlSize;
  readonly strip?: boolean;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.access",
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const menuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(hidden || disabled);
  const label = changed ? (
    <T context="closed access menu of a VM thread that differs from its project">
      Access · Changed
    </T>
  ) : (
    <T context="noun, what a VM may reach">Access</T>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <ComposerControl
                size={size}
                disabled={disabled}
                className="min-w-0 shrink-0"
                aria-label={changed ? gt`VM access, changed for this thread` : gt`VM access`}
                data-composer-shortcut="composer.access"
                {...(strip ? { "data-composer-context-control": true } : {})}
              />
            }
          />
        }
        label={
          <>
            {changed ? <T>VM access, changed for this thread</T> : <T>VM access</T>}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {strip ? (
          <>
            {/* Colored too, since a narrow strip has no room for labels. */}
            <GlobeLockIcon aria-hidden="true" className={cn("size-3", changed && "text-primary")} />
            {/* Unchanged, the icon is enough where a label would cost the strip its others. */}
            <span className={cn("contents", !changed && "@max-xl/composer-surface:hidden")}>
              <ComposerContextLabel>{label}</ComposerContextLabel>
            </span>
          </>
        ) : (
          <>
            <ComposerControlIcon
              icon={GlobeLockIcon}
              size={size}
              className={changed ? "text-primary" : undefined}
            />
            {changed ? <span data-composer-control-label>{label}</span> : null}
          </>
        )}
      </SharedTooltipTrigger>
      <PopoverPopup
        side="top"
        align={strip ? "end" : "start"}
        width="md"
        padding="none"
        aria-label={gt`VM access`}
        initialFocus={panelRef}
        {...menuProps}
      >
        <VmAccessPanel
          // A draft that moves must not show the other project's rows meanwhile.
          key={`${target.environmentId}:${target.projectId}`}
          ref={panelRef}
          target={target}
          onOpenSettings={() => {
            const project = readProject(scopeProjectRef(target.environmentId, target.projectId));
            if (!project) return;
            void navigate({
              to: "/settings/projects",
              search: {
                project: deriveLogicalProjectKeyFromSettings(project, grouping),
                machine: target.environmentId,
                checkout: undefined,
              },
              hash: "vm-network-allowlist",
            });
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

/** The access of the threads a scheduled task starts, in its form. */
export function TaskVmAccessMenu({
  id,
  ...target
}: {
  readonly id: string;
} & Omit<Extract<VmAccessTarget, { readonly kind: "draft" | "task" }>, "kind">) {
  const gt = useGT();
  const panelRef = useRef<HTMLDivElement>(null);
  return (
    <Popover>
      <PopoverTrigger id={id} render={<Button size="sm" variant="outline" />}>
        <GlobeLockIcon />
        {target.change === undefined ? (
          <T context="a scheduled task's VM access">Same as the project</T>
        ) : (
          <T context="a scheduled task's VM access">Changed for this task</T>
        )}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" width="md" padding="none" aria-label={gt`VM access`}>
        <VmAccessPanel ref={panelRef} target={{ ...target, kind: "task" }} />
      </PopoverPopup>
    </Popover>
  );
}
