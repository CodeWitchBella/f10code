import {
  type ComponentProps,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { renderFrameUrl } from "~/rtc/desktopRenderFrames";

import { focusShownPage, usePageHeldBack } from "./pageSealing";
import { SEALED_FRAME_SCRIPT } from "./sealedFrameScript";
import { UnsealedPageCard } from "./UnsealedPageCard";

/**
 * The CSP source for everything a page's frame may show: the files of its asset token, or only
 * itself. CSP can't name an IPv6 address, so such a page keeps the whole scheme.
 */
function frameSource(src: string): string {
  const url = new URL(src, window.location.href);
  if (url.protocol === "blob:") return "blob:";
  if (url.hostname.startsWith("[")) return url.protocol;
  const files = /^.*?\/api\/assets\/[^/]+\//.exec(url.pathname)?.[0];
  const path = url.protocol === "f10render:" ? "/" : (files ?? url.pathname);
  return `${url.protocol}//${url.host}${path}`;
}

// Pages take messages only from their parent window, so the app's have to come from script there.

const EDITABLE = "input,textarea,[contenteditable]:not([contenteditable=false])";

const focusReturnedAt = new WeakMap<Element, number>();

/**
 * Gives a text field or a question of the app its focus back when a page takes it: older browsers
 * let a frame do that at any time, and what the reader types would go to the page. Focus that a
 * pointer over the page or the Tab key brought there stays.
 */
function returnTakenFocus(host: HTMLIFrameElement) {
  const { ownerDocument } = host;
  const view = ownerDocument.defaultView;
  if (view === null) return undefined;
  let tabbed = false;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  ownerDocument.addEventListener("keydown", (event) => (tabbed = event.key === "Tab"), options);
  ownerDocument.addEventListener(
    "focusout",
    ({ target, relatedTarget }) => {
      if (relatedTarget !== null || tabbed) return;
      if (!(target instanceof view.HTMLElement)) return;
      const asking = target.closest("[role=alertdialog]") !== null;
      if (!asking && (!target.matches(EDITABLE) || host.matches(":hover"))) return;
      view.setTimeout(() => {
        if (ownerDocument.activeElement !== host) return;
        focusReturnedAt.set(host, performance.now());
        // Firefox keeps the frame's document focused until the app's window takes over.
        view.focus();
        target.focus({ preventScroll: true });
      });
    },
    options,
  );
  return () => listeners.abort();
}

type SealedFrameProps = ComponentProps<"iframe"> & {
  /** Identifies the visual or file across URLs and revisions; the reader's "Show anyway" is for it. */
  readonly pageId: string;
  readonly src: string;
  readonly sandbox: string;
  readonly hostRef?: React.RefObject<HTMLIFrameElement | null> | undefined;
  /** A VM thread's `html_render` page, which may reach the thread's allowlist. */
  readonly vmPage?: boolean;
  /** False where the app opens the page to work in, such as a dialog, and gives it the focus. */
  readonly inline?: boolean;
  /** A message from the page, which posts to the document around it. */
  readonly onPageMessage: (frame: HTMLIFrameElement, event: MessageEvent) => void;
};

/**
 * Frames a page an agent or a project made. Where the browser can't keep the page off the network,
 * a card takes its place until the reader asks for the page, and nothing of it loads.
 */
export function SealedFrame(props: SealedFrameProps) {
  if (!usePageHeldBack(props.pageId)) return <LoadedSealedFrame {...props} />;
  // An inert frame waits behind the shown one, which has the card.
  return props.inert ? null : (
    <UnsealedPageCard pageId={props.pageId} title={props.title} className={props.className} />
  );
}

/**
 * A page can always navigate its own frame; only the `frame-src` of the document around it stops
 * that. The app's document can't carry one, since environments aren't known when it loads, so an
 * outer frame of the app's does. `ref` is the page's frame, `hostRef` the outer one.
 */
function LoadedSealedFrame({
  pageId,
  className,
  src: address,
  sandbox,
  title,
  allow,
  style,
  hostRef,
  inline = true,
  vmPage = false,
  onPageMessage,
  ...props
}: SealedFrameProps) {
  // One address per mount: the outer frame's policy names it, and a new grant would reload the page.
  const [src] = useState(() => renderFrameUrl(address, vmPage));
  // Only `frame-src`: a `blob:` page inherits this policy from the document that frames it.
  const [srcDoc] = useState(
    () =>
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src ${frameSource(src)}"><style>:root{color-scheme:light dark}html,body{height:100%;margin:0;overflow:hidden}</style><script>${SEALED_FRAME_SCRIPT}</script>`,
  );
  const ownHostRef = useRef<HTMLIFrameElement>(null);
  const host = hostRef ?? ownHostRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens on the app's document for focus that a page takes
  useEffect(
    () => (inline && host.current !== null ? returnTakenFocus(host.current) : undefined),
    [host, inline],
  );
  const { inert } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to the frame that replaced the card's button
  useLayoutEffect(() => {
    if (!inert) focusShownPage(pageId, host.current);
  }, [host, inert, pageId]);
  const [body, setBody] = useState<HTMLElement | null>(null);
  const onMessage = useEffectEvent((event: MessageEvent) => {
    const frame = body?.querySelector("iframe");
    if (frame && event.source === frame.contentWindow) onPageMessage(frame, event);
  });
  // Attach at commit because a fast page may post its initial height before passive effects run.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens on the outer document's window as the page's frame enters it
  useLayoutEffect(() => {
    const view = body?.ownerDocument.defaultView;
    if (!view) return;
    const listener = (event: MessageEvent) => onMessage(event);
    view.addEventListener("message", listener);
    return () => view.removeEventListener("message", listener);
  }, [body]);
  return (
    <>
      {/* oxlint-disable-next-line react/iframe-missing-sandbox -- Holds nothing of the page's; an opaque origin would keep the app's portal out. */}
      <iframe
        ref={host}
        srcDoc={srcDoc}
        title={title}
        allow={allow}
        className={className}
        // A moved frame reloads and gets a new document.
        onLoad={(event) => setBody(event.currentTarget.contentDocument?.body ?? null)}
      />
      {body === null
        ? null
        : createPortal(
            <iframe
              {...props}
              // Before `src`, so the page never loads without it.
              sandbox={sandbox}
              src={src}
              title={title}
              allow={allow}
              style={{ display: "block", width: "100%", height: "100%", border: 0, ...style }}
            />,
            body,
          )}
    </>
  );
}

/** The frame element in the app's document that holds a sealed page's frame. */
export const sealedFrameHost = (frame: HTMLIFrameElement) =>
  frame.ownerDocument.defaultView?.frameElement ?? frame;

export function postToSealedPage(frame: HTMLIFrameElement | null, message: unknown) {
  const view = frame?.ownerDocument.defaultView as
    | (Window & { readonly postToPage?: (message: unknown) => void })
    | null
    | undefined;
  view?.postToPage?.(message);
}

/** Whether the reader's focus is in the page: its own document keeps an active element without it. */
export function isSealedFrameFocused(frame: HTMLIFrameElement) {
  const host = sealedFrameHost(frame);
  return frame.ownerDocument.activeElement === frame && host.ownerDocument.activeElement === host;
}

/** Whether a page's focus was taken from the reader and given back after `time`. */
export const wasFocusTakenSince = (frame: HTMLIFrameElement, time: number) =>
  (focusReturnedAt.get(sealedFrameHost(frame)) ?? -Infinity) >= time;
