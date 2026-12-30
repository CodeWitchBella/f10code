import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { AssistantSelectionMenu } from "../chat/AssistantSelectionMenu";
import {
  intersectSelectionRects,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "~/lib/selectionActions";
import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type KeybindingCommand,
  type KeybindingShortcut,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import {
  type FilePreviewScroll,
  filePreviewRestoreScrollMessage,
  isFilePreviewScrollRestored,
  readFilePreviewScroll,
  type HtmlRenderShortcut,
  htmlRenderShortcutsMessage,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  HTML_RENDER_INERT_LINKS_FRAGMENT,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  htmlRenderHeightFollower,
  htmlRenderResult,
  readHtmlRenderContentSize,
  readHtmlRenderImageRequest,
  readHtmlRenderSelection,
  readHtmlRenderKeyDown,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import {
  isMacPlatform,
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
} from "@t3tools/shared/keybindings";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { lazy, type ReactNode, Suspense, useContext, useEffect, useRef, useState } from "react";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import {
  isSealedFrameFocused,
  postToSealedPage,
  SealedFrame,
  sealedFrameHost,
} from "./SealedFrame";
import { openPageLink } from "./pageLink";
import { createPositionMemory, PreviewPositionKey } from "./previewPosition";
import type { PdfViewState } from "./PdfViewer";

import { useOpenLink } from "~/browser/useOpenLink";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { useHtmlRenderReveal } from "~/hooks/useHtmlRenderReveal";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { resolveShortcutCommand, shortcutConflictKey } from "~/keybindings";
import { normalizeModifierKey } from "~/shortcutModifierState";
import { useOpenIssueLink } from "~/lib/openIssueLink";
import { useOpenChangeRequestLink } from "~/lib/openPullRequestLink";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { useIsVmThread } from "~/state/vmThread";

/**
 * The page reports the keys, and a page script can report any key it likes,
 * so only commands that change what the reader sees are here, never one that
 * changes a thread.
 */
const HTML_RENDER_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.find",
  "preview.find",
  "sidebar.toggle",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "threadPanel.toggle",
  "terminal.toggle",
  "preview.toggle",
  "navigation.back",
  "navigation.forward",
  "thread.previous",
  "thread.next",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
]);

export const isPdfPreviewFile = (path: string): boolean => /\.pdf$/i.test(path);

const PdfViewer = lazy(() => import("./PdfViewer"));

// The document stays mounted while each revision gets a fresh PDF.js document.
function PdfDocument(props: {
  src: string;
  title: string;
  documentKey: string;
  isLocalFile: boolean;
  threadRef: ScopedThreadRef | undefined;
  reconnects: number;
  actions?: ReactNode;
}) {
  const [view, setView] = useState<PdfViewState>({ page: 0, offset: 0, zoom: null, left: 0 });
  return (
    <PdfDocumentRevision
      key={props.documentKey}
      src={props.src}
      title={props.title}
      isLocalFile={props.isLocalFile}
      positionKey={props.documentKey}
      initialView={view}
      onViewChange={setView}
      threadRef={props.threadRef}
      reconnects={props.reconnects}
      actions={props.actions}
    />
  );
}

function PdfDocumentRevision(props: {
  src: string;
  title: string;
  isLocalFile: boolean;
  positionKey: string;
  initialView: PdfViewState;
  onViewChange: (view: PdfViewState) => void;
  threadRef: ScopedThreadRef | undefined;
  reconnects: number;
  actions?: ReactNode;
}) {
  const openLink = useOpenLink(props.threadRef);
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <PdfViewer
        src={props.src}
        title={props.title}
        isLocalFile={props.isLocalFile}
        positionKey={props.positionKey}
        reconnects={props.reconnects}
        initialView={props.initialView}
        onViewChange={props.onViewChange}
        onOpenLink={(url, event) => {
          void openLink(url, { event }).catch((cause: unknown) => console.error(cause));
        }}
        actions={props.actions}
      />
    </Suspense>
  );
}

/**
 * HTML runs in a sandboxed frame with an opaque origin, so a page cannot reach
 * the app's session or storage. PDFs use PDF.js everywhere: a browser's own viewer needs a frame
 * without a sandbox, where a link in the file can replace the whole app.
 */
export function BrowserDocumentFrame(props: {
  readonly src: string;
  readonly title: string;
  readonly pdf: boolean;
  readonly isLocalFile?: boolean;
  readonly htmlRender?: boolean;
  readonly threadRef?: ScopedThreadRef | undefined;
  /** Stable resource identity and revision; defaults to src for callers that reload on URL changes. */
  readonly documentKey?: string | undefined;
  /** Resource identity without its revision: PDF reloads keep the reading position, "Show anyway" holds. */
  readonly documentId?: string | undefined;
  /** Raised when the connection came back: a PDF that had not loaded by then loads from `src`. */
  readonly reconnects?: number;
  /** An `htmlRender` page has loaded in full; other frames cannot tell. */
  readonly onComplete?: () => void;
  /** Toolbar actions for the PDF viewer. */
  readonly pdfActions?: ReactNode;
}) {
  const key = props.documentKey ?? props.src;
  return props.pdf ? (
    <PdfDocument
      key={props.documentId ?? key}
      documentKey={key}
      isLocalFile={props.isLocalFile === true || props.src.startsWith("blob:")}
      src={props.src}
      title={props.title}
      threadRef={props.threadRef}
      reconnects={props.reconnects ?? 0}
      actions={props.pdfActions}
    />
  ) : props.htmlRender ? (
    <HtmlRenderDocument
      key={key}
      pageId={props.documentId ?? key}
      src={props.src}
      title={props.title}
      threadRef={props.threadRef}
      className="min-h-0 flex-1"
      {...(props.onComplete ? { onComplete: props.onComplete } : {})}
    />
  ) : (
    <FileDocument
      key={props.documentId ?? key}
      pageId={props.documentId ?? key}
      documentKey={key}
      src={props.src}
      title={props.title}
      threadRef={props.threadRef}
    />
  );
}

interface FileDocumentRevision {
  readonly key: string;
  readonly src: string;
}

interface FileDocumentFrames {
  readonly shown: FileDocumentRevision;
  readonly next: FileDocumentRevision | null;
}

// Identity, not key, so a late load from a replaced frame cannot uncover a newer unloaded one.
const showRevision =
  (next: FileDocumentRevision) =>
  (current: FileDocumentFrames): FileDocumentFrames =>
    current.next === next ? { shown: next, next: null } : current;

// A page whose load never fires (a stalled subresource) must not pin the previous revision.
const FILE_DOCUMENT_SWAP_TIMEOUT_MS = 5_000;

const savedScrolls = createPositionMemory<FilePreviewScroll>();

// URL renewals keep a revision's first URL, so they do not discard form input or scroll. A new
// revision loads beneath the page on screen, takes its scroll position and replaces it once
// painted, so no blank frame shows and the reader keeps their place.
function FileDocument(props: {
  readonly pageId: string;
  readonly documentKey: string;
  readonly src: string;
  readonly title: string;
  readonly threadRef: ScopedThreadRef | undefined;
}) {
  const openLink = useOpenPageLink(props.threadRef);
  const [frames, setFrames] = useState<FileDocumentFrames>(() => ({
    shown: { key: props.documentKey, src: props.src },
    next: null,
  }));
  if ((frames.next ?? frames.shown).key !== props.documentKey) {
    setFrames({
      shown: frames.shown,
      next:
        frames.shown.key === props.documentKey ? null : { key: props.documentKey, src: props.src },
    });
  }
  const view = useOwnerWindow();
  const { next } = frames;
  const shownFrame = useRef<HTMLIFrameElement>(null);
  const nextFrame = useRef<HTMLIFrameElement>(null);
  const positionKey = useContext(PreviewPositionKey);
  // The page reports its scroll position (see FILE_PREVIEW_SCROLL_SCRIPT); the next revision
  // scrolls there before it is uncovered, and a remount scrolls there once its page loads.
  const [saved] = useState(() => savedScrolls.get(positionKey) ?? null);
  const scroll = useRef(saved);
  const restoreOnLoad = useRef(saved);
  // Two frames let the browser paint the incoming page before it is uncovered.
  const reveal = (revision: FileDocumentRevision) =>
    view.requestAnimationFrame(() =>
      view.requestAnimationFrame(() => setFrames(showRevision(revision))),
    );
  const onFrameMessage = (frame: HTMLIFrameElement, event: MessageEvent) => {
    const position = readFilePreviewScroll(event.data);
    if (position !== undefined) {
      if (frame === shownFrame.current) {
        scroll.current = position;
        restoreOnLoad.current = null;
        savedScrolls.set(positionKey, position);
      }
      return;
    }
    if (next !== null && frame === nextFrame.current && isFilePreviewScrollRestored(event.data)) {
      reveal(next);
      return;
    }
    const link = readHtmlRenderLinkRequest(event.data);
    if (link !== undefined) openPageLink(frame, event, link.url, (url) => openLink(url, link));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- swaps in a revision whose load event never arrives
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setFrames(showRevision(next)), FILE_DOCUMENT_SWAP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [next]);
  // The shown frame stays last so it paints on top and is never moved, which would reload it.
  return (
    <div className="relative min-h-0 flex-1">
      {[next, frames.shown].map((revision) =>
        revision === null ? null : (
          <SealedFrame
            key={revision.key}
            pageId={props.pageId}
            ref={revision === next ? nextFrame : shownFrame}
            onPageMessage={onFrameMessage}
            src={revision.src}
            title={props.title}
            className="absolute inset-0 size-full border-0"
            style={{ backgroundColor: "Canvas" }}
            // No popups: a page could send data in the address of one.
            sandbox="allow-scripts allow-forms allow-downloads"
            inert={revision === next}
            aria-hidden={revision === next ? true : undefined}
            onLoad={(event) => {
              const restore = revision === next ? scroll.current : restoreOnLoad.current;
              restoreOnLoad.current = null;
              if (restore === null) {
                if (revision === next) reveal(revision);
                return;
              }
              postToSealedPage(event.currentTarget, filePreviewRestoreScrollMessage(restore));
            }}
          />
        ),
      )}
    </div>
  );
}

// Keys and images require frame focus and recent reader activity, which a page can wait for.
// Neither leaves the app; links do, so `openPageLink` asks for more.
const isReaderInFrame = (frame: HTMLIFrameElement) =>
  isSealedFrameFocused(frame) &&
  (frame.ownerDocument.defaultView ?? window).navigator.userActivation?.isActive !== false;

/** Opens a link the reader clicked in a page, as chat Markdown does. */
function useOpenPageLink(threadRef: ScopedThreadRef | undefined) {
  const openChangeRequestLink = useOpenChangeRequestLink(threadRef);
  const openIssueLink = useOpenIssueLink(threadRef);
  const openLink = useOpenLink(threadRef);
  const gt = useGT();
  const m = useMessages();
  return (url: string, modifiers: { readonly metaKey: boolean; readonly ctrlKey: boolean }) => {
    const event = {
      ...modifiers,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    };
    if (
      threadRef !== undefined &&
      !modifiers.metaKey &&
      !modifiers.ctrlKey &&
      (openChangeRequestLink(event, url, undefined, threadRef.environmentId) ||
        openIssueLink(event, url, threadRef.environmentId))
    ) {
      return;
    }
    void openLink(url, { event: modifiers }).catch((cause: unknown) => {
      console.error(cause);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open in browser`,
          description: thrownErrorMessage(cause, m) ?? gt`An error occurred.`,
        }),
      );
    });
  };
}

/** Keep the initial URL while mounted; re-signing must not reload the page. */
export function HtmlRenderDocument(props: {
  /** See SealedFrame: the same for every view of one visual. */
  readonly pageId: string;
  readonly onSelectionHandled?: () => void;
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly src: string;
  readonly title: string;
  /** The frame element in the app's document, for a dialog to focus. */
  readonly hostRef?: React.RefObject<HTMLIFrameElement | null>;
  readonly className?: string;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onContentHeight?: (
    displayHeight: number,
    measured: { readonly width: number | undefined; readonly height: number },
  ) => void;
  /** The frame still has an estimated height, so the page stays hidden until it reports its own. */
  readonly awaitingHeight?: boolean;
  /** The page has reported in and finished loading, so it is not an error or cut page. */
  readonly onComplete?: () => void;
  readonly onUnhandledEscape?: () => void;
  /** Keeps the page's scrollIntoView calls from scrolling the host, for frames inline in the chat. */
  readonly containScroll?: boolean | undefined;
  /** Reports fullscreen changes so virtualized rows can stay mounted. */
  readonly onFullscreenChange?: ((fullscreen: boolean) => void) | undefined;
}) {
  const theme = useHtmlRenderTheme();
  const vmPage = useIsVmThread(props.threadRef);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const ownHostRef = useRef<HTMLIFrameElement>(null);
  // The frame in the app's document, which the selection menu goes by.
  const hostRef = props.hostRef ?? ownHostRef;
  const [selection, setSelection] = useState<ReturnType<typeof readHtmlRenderSelection>>(null);
  const tooLong = selection && selection.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const menuRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const pendingCite = useRef<{
    chord: NonNullable<ReturnType<typeof readHtmlRenderKeyDown>>;
    held: KeybindingShortcut;
  } | null>(null);
  const selectionAction = (action: ((text: string) => boolean) | undefined) =>
    action &&
    (() => {
      if (!selection || !action(selection.text)) return;
      setSelection(null);
      props.onSelectionHandled?.();
    });
  const [src] = useState(
    () =>
      `${props.src.split("#", 1)[0]}${htmlRenderThemeFragment(theme)}${HTML_RENDER_INERT_LINKS_FRAGMENT}${props.containScroll ? HTML_RENDER_CONTAIN_SCROLL_FRAGMENT : ""}`,
  );
  const [loaded, setLoaded] = useState(false);
  const reveal = useHtmlRenderReveal(hostRef, props.awaitingHeight !== true || loaded);
  const progress = useRef({ hasHeight: false, hasLoaded: false });
  const report = (step: "hasHeight" | "hasLoaded") => {
    if (progress.current[step]) return;
    progress.current[step] = true;
    if (progress.current.hasHeight && progress.current.hasLoaded) props.onComplete?.();
  };
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [followHeight] = useState(htmlRenderHeightFollower);
  const postTheme = () => {
    postToSealedPage(frameRef.current, htmlRenderThemeMessage(theme));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts the current theme to the sandboxed iframe's window
  useEffect(postTheme, [theme]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const environmentKeybindings = useAtomValue(
    serverEnvironment.configValueAtom(props.threadRef?.environmentId ?? null),
    (config) => config?.keybindings,
  );
  // Replay only Cmd/Ctrl chords exclusive to allowed commands regardless of when; live resolution could
  // otherwise type in the composer.
  const mac = isMacPlatform(navigator.platform);
  const resolve = (shortcut: KeybindingShortcut): HtmlRenderShortcut => ({
    key: shortcut.key,
    metaKey: shortcut.metaKey || (shortcut.modKey && mac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
  });
  const canForward = (command: KeybindingCommand) =>
    HTML_RENDER_SHORTCUT_COMMANDS.has(command) ||
    (command === "chat.citeSelection" && !!props.onCite && !!selection && !tooLong);
  const blocked = [...keybindings, ...(environmentKeybindings ?? [])]
    .filter((binding) => !canForward(binding.command))
    .map((binding) => resolve(binding.shortcut));
  const shortcutsByKey = new Map<string, HtmlRenderShortcut>();
  for (const { command, shortcut } of keybindings) {
    if (canForward(command) && (shortcut.metaKey || shortcut.ctrlKey || shortcut.modKey)) {
      shortcutsByKey.set(shortcutConflictKey(shortcut), resolve(shortcut));
    }
  }
  const shortcuts = [...shortcutsByKey.values()];
  const postShortcuts = () => {
    postToSealedPage(frameRef.current, htmlRenderShortcutsMessage(shortcuts, blocked));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts allowed and blocked shortcuts to the sandboxed iframe's window
  useEffect(postShortcuts, [blocked, shortcuts]);
  // Pages can forge key/code pairs; reject pairs matching other bindings and require named keys to match the
  // shortcut.
  const isShortcut = (key: NonNullable<ReturnType<typeof readHtmlRenderKeyDown>>) => {
    const matches = (shortcut: HtmlRenderShortcut) =>
      matchesKeybindingShortcut(key, { ...shortcut, modKey: false }, navigator.platform);
    const allowed = shortcuts.filter(matches);
    return (
      allowed.length > 0 &&
      !blocked.some(matches) &&
      (key.key.length === 1 ||
        key.key === "Dead" ||
        allowed.some((shortcut) => shortcut.key === normalizeEventKey(key.key)))
    );
  };
  const open = useOpenPageLink(props.threadRef);
  const { onFullscreenChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports fullscreen to the parent while the image viewer is open, and clears it on unmount
  useEffect(() => {
    if (expandedImage === null) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expandedImage, onFullscreenChange]);
  const onFrameMessage = (frame: HTMLIFrameElement, event: MessageEvent) => {
    const size = readHtmlRenderContentSize(event.data);
    if (size !== undefined) {
      report("hasHeight");
      props.onContentHeight?.(followHeight(size.height, event.timeStamp), size);
      return;
    }
    if (props.onCite || props.onAskInSideChat) {
      const selected = readHtmlRenderSelection(event.data);
      if (selected !== undefined) {
        const active = sealedFrameHost(frame).ownerDocument.activeElement;
        if (
          isSealedFrameFocused(frame) ||
          (selected === null && !menuRef.current?.contains(active))
        ) {
          setSelection(selected);
        }
        return;
      }
    }
    if (!isSealedFrameFocused(frame)) return;
    const key = readHtmlRenderKeyDown(event.data);
    // Escape does not grant transient user activation.
    if (key?.key === "Escape") {
      if (expandedImage === null) props.onUnhandledEscape?.();
      return;
    }
    const linkRequest = readHtmlRenderLinkRequest(event.data);
    if (linkRequest !== undefined) {
      openPageLink(frame, event, linkRequest.url, (url) => {
        open(url, linkRequest);
        postToSealedPage(frame, htmlRenderResult(linkRequest.id));
      });
      return;
    }
    if (!isReaderInFrame(frame)) return;
    if (key !== undefined) {
      if (isShortcut(key)) {
        // A page can report any key. Focus the toolbar so Enter cannot activate a button.
        if (resolveShortcutCommand(key, keybindings) === "chat.citeSelection") {
          pendingCite.current = { chord: key, held: { ...key, modKey: false } };
          menuRef.current?.focus({ preventScroll: true });
          return;
        }
        const host = sealedFrameHost(frame);
        const view = host.ownerDocument.defaultView ?? window;
        host.dispatchEvent(
          new view.KeyboardEvent("keydown", { ...key, view, bubbles: true, cancelable: true }),
        );
      }
      return;
    }
    const imageRequest = readHtmlRenderImageRequest(event.data);
    if (imageRequest !== undefined) {
      setExpandedImage({ images: [...imageRequest.images], index: imageRequest.index });
    }
  };
  return (
    <>
      <SealedFrame
        pageId={props.pageId}
        ref={frameRef}
        hostRef={hostRef}
        inline={props.onUnhandledEscape === undefined}
        onPageMessage={onFrameMessage}
        vmPage={vmPage}
        src={src}
        title={props.title}
        // Never allow-same-origin: the opaque origin keeps the page out of the app's session.
        sandbox="allow-scripts allow-forms"
        // Lets a page's video or image viewer take the screen.
        allow="fullscreen"
        loading={props.onUnhandledEscape === undefined ? "lazy" : "eager"}
        onLoad={(event) => {
          setLoaded(true);
          setSelection(null);
          report("hasLoaded");
          const frame = event.currentTarget;
          // The viewer focuses the outer frame when it opens, and a navigation can leave the frame
          // element focused while keys still go to the old document.
          const host = sealedFrameHost(frame);
          if (props.onUnhandledEscape !== undefined && host.ownerDocument.activeElement === host) {
            frame.focus();
            frame.contentWindow?.focus();
          }
          // Covers a theme change that landed while the page was loading.
          postTheme();
          postShortcuts();
        }}
        // Match the blank document's scheme to avoid dark-mode white flashes, then follow the app after load.
        className={cn("border-0 scheme-light", reveal, props.className)}
        style={loaded ? { colorScheme: theme.appearance } : undefined}
      />
      {(props.onCite || props.onAskInSideChat) && selection ? (
        <AssistantSelectionMenu
          ref={(menu) => {
            menuRef.current = menu;
            if (!menu) return;
            const host = hostRef.current;
            if (!host) return;
            const view = host.ownerDocument.defaultView ?? window;
            const box = host.getBoundingClientRect();
            // The expanded preview is zoomed; the page reports its own unzoomed pixels.
            const zoom = box.width / host.offsetWidth || 1;
            const size = menu.getBoundingClientRect();
            const position = resolveSelectionToolbarPosition({
              bounds: intersectSelectionRects(box, selectionClipRects(host.parentElement)),
              viewport: { width: view.innerWidth, height: view.innerHeight },
              selection: {
                top: box.top + selection.top * zoom,
                bottom: box.top + selection.bottom * zoom,
              },
              anchorLeft: box.left + selection.left * zoom,
              size,
            });
            menu.style.left = `${(position.x - box.left) / zoom}px`;
            menu.style.top = `${(position.y - box.top) / zoom}px`;
          }}
          citeButtonRef={citeButtonRef}
          onKeyUp={(event) => {
            const pending = pendingCite.current;
            if (!pending || !event.isTrusted || event.target !== event.currentTarget) return;
            // Both physical keys can release the same modifier before the trigger key.
            const modifier = normalizeModifierKey(event.key);
            if (modifier && pending.chord[modifier]) {
              pendingCite.current = {
                ...pending,
                held: { ...pending.held, [modifier]: event[modifier] },
              };
              return;
            }
            pendingCite.current = null;
            if (
              event.code === pending.chord.code &&
              matchesKeybindingShortcutModifiers(event, pending.held, navigator.platform) &&
              resolveShortcutCommand({ ...pending.chord, key: event.key }, keybindings) ===
                "chat.citeSelection"
            )
              citeButtonRef.current?.click();
          }}
          className="absolute w-max max-w-full"
          onBlur={(event) => {
            pendingCite.current = null;
            if (
              event.relatedTarget !== hostRef.current &&
              !event.currentTarget.contains(event.relatedTarget)
            )
              setSelection(null);
          }}
          tooLong={!!tooLong}
          onCite={selectionAction(props.onCite)}
          onAskInSideChat={selectionAction(props.onAskInSideChat)}
          dismiss={() => setSelection(null)}
        />
      ) : null}
      {expandedImage !== null ? (
        <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
    </>
  );
}
