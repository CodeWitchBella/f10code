import { GUEST_RENDER_ROUTE, GUEST_SHARE_PARAM } from "@t3tools/contracts";
import {
  type HtmlRenderReference,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderFrameHeight,
  htmlRenderHeightFollower,
  htmlRenderResult,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderContentHeight,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStopGuestLoopback } from "~/browser/guestLoopback";
import { openPageLink } from "~/components/files/pageLink";
import { usePageHeldBack } from "~/components/files/pageSealing";
import { postToSealedPage, SealedFrame } from "~/components/files/SealedFrame";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { observeResize } from "~/lib/observeResize";

/**
 * A visual the agent published, as the guest sees it. The server sends it with a sandbox CSP and
 * the frame is sandboxed too, so the page runs scripts in an opaque origin. It can size itself
 * and ask to open a web link; it cannot reach the guest's session.
 */
export function GuestHtmlRender({
  itemId,
  reference,
  shareId,
}: {
  readonly itemId: string;
  readonly reference: HtmlRenderReference;
  readonly shareId: string;
}) {
  const theme = useHtmlRenderTheme();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [contentHeight, setContentHeight] = useState<number>();
  const [followHeight] = useState(htmlRenderHeightFollower);
  // The theme rides in the fragment for the first paint; later changes are posted. The page sits
  // inline among the shared messages, so its scrollIntoView calls are contained.
  const [src] = useState(
    () =>
      `${GUEST_RENDER_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&item=${encodeURIComponent(itemId)}${htmlRenderThemeFragment(theme)}${HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}`,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the frame box and follows its width with a ResizeObserver before paint
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes to the iframe's window
  useEffect(() => {
    postToSealedPage(frameRef.current, htmlRenderThemeMessage(theme));
  }, [theme]);
  const stopGuestLoopback = useStopGuestLoopback();
  const onPageMessage = (frame: HTMLIFrameElement, event: MessageEvent) => {
    const height = readHtmlRenderContentHeight(event.data);
    if (height !== undefined) {
      setContentHeight(followHeight(height, event.timeStamp));
      return;
    }
    const link = readHtmlRenderLinkRequest(event.data);
    if (link === undefined) return;
    openPageLink(frame, event, link.url, (url) => {
      if (!stopGuestLoopback(url)) window.open(url, "_blank", "noopener,noreferrer");
      postToSealedPage(frame, htmlRenderResult(link.id));
    });
  };

  const pageId = `${shareId}:${itemId}`;
  const heldBack = usePageHeldBack(pageId);

  return (
    <div
      ref={boxRef}
      style={
        // The card brings its own height.
        heldBack ? undefined : { height: htmlRenderFrameHeight(reference, width, contentHeight) }
      }
    >
      <SealedFrame
        pageId={pageId}
        ref={frameRef}
        onPageMessage={onPageMessage}
        src={src}
        title={reference.title}
        sandbox="allow-scripts allow-forms allow-downloads"
        className="block size-full rounded-lg border border-border"
      />
    </div>
  );
}
