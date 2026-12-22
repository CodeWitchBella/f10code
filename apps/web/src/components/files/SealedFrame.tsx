import { type ComponentProps, type Ref, useEffectEvent, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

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
const POST_SCRIPT = `function postToPage(m){document.querySelector("iframe").contentWindow.postMessage(m,"*")}`;

/**
 * A page can always navigate its own frame; only the `frame-src` of the document around it stops
 * that. The app's document can't carry one, since environments aren't known when it loads, so an
 * outer frame of the app's does. `ref` is the page's frame, `hostRef` the outer one.
 */
export function SealedFrame({
  className,
  src,
  sandbox,
  title,
  allow,
  style,
  hostRef,
  onPageMessage,
  ...props
}: ComponentProps<"iframe"> & {
  readonly src: string;
  readonly sandbox: string;
  readonly hostRef?: Ref<HTMLIFrameElement> | undefined;
  /** A message from the page, which posts to the document around it. */
  readonly onPageMessage: (frame: HTMLIFrameElement, event: MessageEvent) => void;
}) {
  // Only `frame-src`: a `blob:` page inherits this policy from the document that frames it.
  const [srcDoc] = useState(
    () =>
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src ${frameSource(src)}"><style>:root{color-scheme:light dark}html,body{height:100%;margin:0;overflow:hidden}</style><script>${POST_SCRIPT}</script>`,
  );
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
        ref={hostRef}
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
