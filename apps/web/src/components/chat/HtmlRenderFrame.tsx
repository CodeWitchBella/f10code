import type { EnvironmentId, ScopedThreadRef, VmPageBlockedHost } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { HTTP_UNAVAILABLE_MESSAGE } from "@t3tools/client-runtime/rpc";
import { T, useGT, useMessages, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { usePageHeldBack } from "../files/pageSealing";
import { UnsealedPageCard } from "../files/UnsealedPageCard";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { PageBlockedNotice } from "../vmAccess/PageBlockedNotice";
import { useIsVmThread } from "~/state/vmThread";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MIN_URL_LIFE_MS = 5 * 60_000;
const MAX_MEASURED_CONTENT_HEIGHTS = 200;

// The height each render's page last reported, so a remounted frame opens at it before its page loads.
const measuredContentHeights = new Map<string, number>();

function rememberContentHeight(attachmentId: string, height: number) {
  measuredContentHeights.delete(attachmentId);
  measuredContentHeights.set(attachmentId, height);
  if (measuredContentHeights.size > MAX_MEASURED_CONTENT_HEIGHTS) {
    const oldest = measuredContentHeights.keys().next().value;
    if (oldest !== undefined) measuredContentHeights.delete(oldest);
  }
}

// So a remounted frame has its notice at once, and the rows below it don't move.
const blockedHostsOf = new Map<string, ReadonlyArray<VmPageBlockedHost>>();

interface HtmlRenderFrameProps {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  /** The thread that made the page, another than the one it is shown in after a fork. */
  readonly sourceRef: ScopedThreadRef;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}

export function HtmlRenderFrame(props: HtmlRenderFrameProps) {
  const pageId = `${props.environmentId}:${props.htmlRender.attachmentId}`;
  const heldBack = usePageHeldBack(pageId);
  // A new mount mints its own URL; the card's may have expired by the time it is answered.
  return (
    <HtmlRenderFrameContent key={String(heldBack)} {...props} pageId={pageId} heldBack={heldBack} />
  );
}

function HtmlRenderFrameContent(
  props: HtmlRenderFrameProps & { readonly pageId: string; readonly heldBack: boolean },
) {
  const gt = useGT();
  const m = useMessages();
  const { attachmentId, title } = props.htmlRender;
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  // Client fonts can exceed the server-measured height and cause nested scrolling.
  const [contentHeight, setContentHeight] = useState(() =>
    measuredContentHeights.get(attachmentId),
  );
  const height = htmlRenderFrameHeight(props.htmlRender, width, contentHeight);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [loaded, setLoaded] = useState<{
    src: string;
    expiresAt: number;
    /** The URL can stay the same when the page has to load again. */
    generation: number;
  } | null>(null);
  const [reloading, setReloading] = useState(false);
  const fresh = useIsVmThread(props.sourceRef);
  const assetUrl = useLongLivedAssetUrl(
    loaded === null || reloading ? props.environmentId : null,
    resource,
    { renderFrame: true, fresh },
  );
  const [blockedHosts, setBlockedHosts] = useState(() => blockedHostsOf.get(attachmentId));
  if ((loaded === null || reloading) && assetUrl._tag === "Success") {
    setLoaded({
      src: assetUrl.url,
      expiresAt: assetUrl.expiresAt,
      generation: (loaded?.generation ?? 0) + 1,
    });
    setReloading(false);
    setBlockedHosts(assetUrl.blockedHosts);
    if (assetUrl.blockedHosts === undefined) blockedHostsOf.delete(attachmentId);
    else blockedHostsOf.set(attachmentId, assetUrl.blockedHosts);
  }
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedSrc !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);

  // Its own height, not the page's: the card is small, and can't fit in the smallest pages.
  if (props.heldBack && !failed) {
    return (
      <UnsealedPageCard
        pageId={props.pageId}
        title={title}
        className="rounded-lg border border-border"
      />
    );
  }

  const notice = (className: string) =>
    blockedHosts === undefined ? null : (
      <PageBlockedNotice
        threadRef={props.sourceRef}
        blockedHosts={blockedHosts}
        onAllowed={() => setReloading(true)}
        className={className}
      />
    );

  return (
    <>
      <div ref={observeBox} className="group/html-render relative" style={{ height }}>
        {src !== null ? (
          <>
            <HtmlRenderDocument
              key={loaded?.generation}
              pageId={props.pageId}
              src={src}
              title={title}
              threadRef={props.threadRef}
              className="block size-full"
              containScroll
              onContentHeight={(height) => {
                rememberContentHeight(attachmentId, height);
                setContentHeight(height);
              }}
              onFullscreenChange={onFullscreenChange}
            />
            <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Open full screen`}
                    size="icon-xs"
                    variant="glass"
                    onClick={async () => {
                      const url =
                        loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS
                          ? src
                          : await refresh().catch(() => null);
                      if (url !== null) {
                        const fullscreenUrl = new URL(url, window.location.href);
                        fullscreenUrl.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
                        setExpandedSrc(fullscreenUrl.href);
                      } else
                        toastManager.add({
                          type: "error",
                          title: gt`Page unavailable`,
                          description: gt`Reconnect to the environment and try again.`,
                        });
                    }}
                  />
                }
                label={
                  <>
                    <T>Open full screen</T>
                  </>
                }
                side="left"
              >
                <Maximize2Icon className="size-3.5" />
              </SharedTooltipTrigger>
            </div>
            {expandedSrc !== null ? (
              <HtmlRenderDialog
                pageId={props.pageId}
                src={expandedSrc}
                htmlRender={props.htmlRender}
                threadRef={props.threadRef}
                generation={loaded?.generation}
                notice={notice("mt-2 rounded-lg bg-background px-3 py-2")}
                onClose={() => setExpandedSrc(null)}
              />
            ) : null}
          </>
        ) : failed && assetUrl.reason === "http-unavailable" ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            {m(HTTP_UNAVAILABLE_MESSAGE)}
          </p>
        ) : failed ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            <T>
              Unable to load <Var>{title}</Var>
            </T>
          </p>
        ) : null}
      </div>
      {notice("pt-1.5")}
    </>
  );
}
