import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CREATED_GUEST_LINK_ENDED,
  createdGuestLinkState,
  GUEST_SHARE_ACTION_LABELS,
  type GuestShareCreateFailure,
  guestShareCreateFailure,
  guestShareLabel,
} from "@t3tools/client-runtime/state/guest-share";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import * as Atom from "effect/reactivity/Atom";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useAssetUrls } from "~/assets/assetUrls";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageAttachments } from "./GuestMessageAttachments";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { canShareWithGuestAtom, guestSharingPausedAtom } from "./guestShareAvailability";
import { runGuestShareAction, useGuestShareView } from "./guestShareActions";
import { guestShareDialog, openGuestShareDialog } from "./guestShareDialogState";
import { GuestShareIcons } from "./GuestShareSign";

const NO_THREAD = Atom.make(null);
const selectGuestShare = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.thread.guestShare ?? null;

function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  return useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadDetails.quietThreadAtom(threadRef),
    selectGuestShare,
  );
}

export function GuestShareDialogHost() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  const close = () => guestShareDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <GuestShareDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | {
      readonly status: "created";
      readonly url: string;
      readonly shareId: GuestShareId;
      /** The thread's list entry has shown this link. */
      readonly seen: boolean;
      readonly copied: boolean;
    }
  | ({ readonly status: "failed" } & GuestShareCreateFailure);

function GuestShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  // The list has every thread, also one that was never opened, so an active share always shows.
  const thread = useThreadShell(threadRef);
  const current = useGuestShareView(threadRef.environmentId, thread?.guestShare);
  const messagesWait = (thread?.pendingGuestMessageCount ?? 0) > 0;
  const canCreate = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId),
  );
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const [created, setState] = useState<CreateState>({ status: "idle" });
  const link = created.status === "created" ? createdGuestLinkState(created, current) : null;
  if (created.status === "created" && link === "open" && !created.seen) {
    setState({ ...created, seen: true });
  }
  const state: CreateState =
    link === "ended" ? { status: "failed", message: CREATED_GUEST_LINK_ENDED } : created;
  const markCopied = () =>
    setState((now) => (now.status === "created" ? { ...now, copied: true } : now));
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: markCopied,
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  const m = useMessages();
  const view = useOwnerWindow();

  const create = async () => {
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Success") {
      const { url, share } = result.value;
      setState({ status: "created", url, shareId: share.id, seen: false, copied: false });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "failed", ...guestShareCreateFailure(squashAtomCommandFailure(result)) });
  };

  return (
    <Dialog
      open
      onOpenChange={(open, { reason }) => {
        if (open || state.status === "creating") return;
        // The link is shown only once, so Escape or a click beside the dialog can't lose it.
        if (state.status === "created" && !state.copied && reason !== "close-press") return;
        onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The guest watches this thread live, including command output and the agent&apos;s
              reasoning. Each message they send waits until you send or dismiss it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state.status === "created" ? (
            <>
              <div className="flex items-center gap-2">
                <Input
                  data-broadcast-field
                  readOnly
                  aria-label={gt`Guest link`}
                  value={state.url}
                  onFocus={(event) => event.currentTarget.select()}
                  onCopy={markCopied}
                />
                <Button size="sm" variant="outline" onClick={() => copyToClipboard(state.url)}>
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                  {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
                </Button>
              </div>
              <p className="text-foreground text-sm">
                <T>Copy it now: this link is shown only once.</T>
              </p>
              <GuestLinkTerms />
            </>
          ) : (
            <>
              <GuestLinkTerms />
              {messagesWait ? (
                <p className="text-sm text-warning-foreground">
                  <T>
                    Send or dismiss the guest messages that wait in the thread before you create a
                    new link.
                  </T>
                </p>
              ) : current === null || current.status === "ended" ? null : (
                <p className="text-sm text-warning-foreground">
                  {current.guestName === null
                    ? gt`A new link ends the current one, for everyone who joined with it.`
                    : gt`A new link ends the current one, and ${{ guestName: current.guestName }} loses access in every browser.`}
                </p>
              )}
            </>
          )}
          {state.status === "failed" ? (
            <p role="alert" className="text-destructive-foreground text-sm">
              {m(state.message)}{" "}
              {state.setup === undefined ? null : (
                <Link
                  to={state.setup === "labs" ? "/settings/labs" : "/settings/access"}
                  hash={state.setup === "labs" ? "guest-links" : ""}
                  search={{ machine: threadRef.environmentId }}
                  className="underline"
                  onClick={() => {
                    if (view !== window) void window.desktopBridge?.revealWindow();
                    onClose();
                  }}
                >
                  {gt`Open Settings`}
                </Link>
              )}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {state.status === "created" ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={state.status === "creating"}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                onClick={() => void create()}
                disabled={!canCreate || messagesWait || state.status === "creating"}
              >
                {state.status === "creating" ? gt`Creating...` : gt`Create link`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function GuestLinkTerms() {
  return (
    <ul className="list-disc space-y-1 ps-4 text-muted-foreground text-sm">
      <li>
        <T>It works for 24 hours, in several browsers. Then access ends.</T>
      </li>
      <li>
        <T>Anyone who has the link can join until you revoke it.</T>
      </li>
    </ul>
  );
}

/** Header sign of a shared thread. Its menu ends the link or the guest. */
export function GuestShareIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const share = useThreadGuestShare(threadRef);
  const view = useGuestShareView(threadRef.environmentId, share);
  const paused = useAtomValue(guestSharingPausedAtom(threadRef.environmentId));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const canShare = useAtomValue(canShareWithGuestAtom(threadRef.environmentId));
  if (share === null || view === null) return null;
  const label = m(guestShareLabel(view));
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button size="xs" variant="ghost-muted" aria-label={gt`Guest access: ${{ label }}`} />
        }
      >
        <GuestShareIcons view={view} />
        <span className="max-w-40 truncate max-sm:sr-only">
          {view.status === "joined" ? (view.guestName ?? label) : label}
        </span>
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>
            {label}
            {view.status === "ended" ? null : (
              <>
                {" · "}
                <ExpiresIn environmentId={threadRef.environmentId} expiresAt={share.expiresAt} />
              </>
            )}
            {paused && view.status !== "ended" ? (
              <span className="block max-w-64 text-warning-foreground">
                <T>Paused: guests see nothing while Guest links are off in Settings &gt; Labs.</T>
              </span>
            ) : null}
          </MenuGroupLabel>
          {canOperate
            ? view.actions.map((action) => (
                <MenuItem
                  key={action}
                  variant={action === "revoke-guest-link" ? "default" : "destructive"}
                  onClick={() => void runGuestShareAction(threadRef, view.shareId, action)}
                >
                  {m(GUEST_SHARE_ACTION_LABELS[action])}
                </MenuItem>
              ))
            : null}
          {canShare ? (
            <MenuItem onClick={() => openGuestShareDialog(threadRef)}>
              <T>Create a new link…</T>
            </MenuItem>
          ) : null}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function ExpiresIn(props: { readonly environmentId: EnvironmentId; readonly expiresAt: string }) {
  const m = useMessages();
  const nowMs = toServerClock(props.environmentId, useNowSecond());
  return formatExpiresInLabel(props.expiresAt, nowMs, m);
}

/**
 * A guest's messages wait at the end of the timeline until the owner sends or dismisses each one.
 * Sent ones then show in the timeline as normal user messages with the guest's name.
 */
export function GuestPendingMessages({
  threadRef,
  onImageExpand,
  onFileOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const gt = useGT();
  const share = useThreadGuestShare(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useOrchestrationCommand(threadEnvironment.resolveGuestMessage, {
    label: "resolve guest message",
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<GuestMessageId>>(new Set());
  const pending = share?.messages.filter((message) => message.status === "pending") ?? [];
  // The files are the thread's attachments, which the owner's environment serves like any other.
  const images = pending.flatMap((message) => message.attachments ?? []).filter(isImageAttachment);
  const imageUrls = useAssetUrls(
    threadRef.environmentId,
    images.map((image) => ({ _tag: "attachment" as const, attachmentId: image.id })),
  );
  const imageUrlById = new Map(
    images.flatMap((image, index) => {
      const url = imageUrls[index];
      return url ? [[image.id, url] as const] : [];
    }),
  );
  if (share === null || pending.length === 0) return null;
  const guestName = share.guestName ?? gt`Guest`;
  const openImage = (attachment: ChatAttachment) => {
    const preview = buildExpandedImagePreview(
      images.map((image) => ({ ...image, previewUrl: imageUrlById.get(image.id) ?? "" })),
      attachment.id,
    );
    if (preview) onImageExpand(preview);
  };

  const resolve = async (guestMessageId: GuestMessageId, decision: "send" | "dismiss") => {
    setBusyIds((ids) => new Set(ids).add(guestMessageId));
    await resolveGuestMessage({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, guestMessageId, decision },
    });
    setBusyIds((ids) => {
      const next = new Set(ids);
      next.delete(guestMessageId);
      return next;
    });
  };

  return (
    <ol
      className="chat-content-lane flex flex-col gap-4 pb-4"
      aria-label={gt`${plural(
        { count: pending.length },
        {
          one: part`${{ count: pending.length }} guest message waiting`,
          other: part`${{ count: pending.length }} guest messages waiting`,
        },
      )}`}
      aria-live="polite"
    >
      {pending.map((message) => {
        const busy = busyIds.has(message.id);
        return (
          <li key={message.id} className="flex flex-col items-end gap-1">
            <GuestMessageName name={guestName} />
            <div
              className={cn(
                "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-foreground",
                guestBubbleClassName(true),
              )}
            >
              <GuestMessageAttachments
                attachments={message.attachments ?? []}
                imageUrl={(attachment) => imageUrlById.get(attachment.id)}
                onOpenImage={openImage}
                onOpenFile={onFileOpen}
              />
              {message.text ? (
                <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {message.text}
                </p>
              ) : null}
            </div>
            {canOperate ? (
              <div className="flex items-center gap-1 pe-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  aria-label={gt`Dismiss message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "dismiss")}
                >
                  <T>Dismiss</T>
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  aria-label={gt`Send message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "send")}
                >
                  <T>Send</T>
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
