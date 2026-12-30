import { framedAssetUrl } from "@t3tools/shared/htmlRender";
import { requireNativeView } from "expo";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View, type NativeSyntheticEvent, type ViewProps } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { webViewSealsPages } from "../../lib/pageSealing";
import { mobileLoopbackBridge } from "../../rtc/mobileLoopbackBridge";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { useStopGuestLoopback } from "../../lib/guestLoopback";

const NativeOfflinePage = webViewSealsPages
  ? requireNativeView<
      ViewProps & {
        readonly url: string;
        readonly onLoaded: () => void;
        readonly onFailed: () => void;
        readonly onUnavailable: () => void;
        readonly onOpenLink: (event: NativeSyntheticEvent<{ readonly url: string }>) => void;
      }
    >("T3OfflinePage")
  : null;

/** Whether an HTML file at `uri` can run its scripts here: over RTC, on a WebView that can hold them. */
export const canShowOfflineHtmlPage = (uri: string): boolean =>
  NativeOfflinePage !== null && mobileLoopbackBridge()?.environmentOf(uri) !== undefined;

/** An HTML file over an RTC route: complete with scripts and styles, and without any network. */
export function OfflineHtmlPage(props: {
  readonly uri: string;
  /** Another view holds what keeps the page offline. */
  readonly onUnavailable: () => void;
  readonly onOpenPdf: (uri: string) => void;
  readonly onLoad?: (() => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
}) {
  const gt = useGT();
  const stopGuestLoopback = useStopGuestLoopback();
  const top = useContentTopInset();
  const bottom = useContentBottomInset();
  const [attempt, setAttempt] = useState(0);
  const failed = useRef(false);
  const [page, setPage] = useState<{ readonly attempt: number; readonly url: string } | null>(null);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold the page's loopback grant while the viewer shows it and revoke it on close.
  useEffect(() => {
    // A page that already loaded stays when its connection ends; it only can't load more.
    const fail = () => setState((current) => (current === "loaded" ? current : "failed"));
    const grant = mobileLoopbackBridge()?.openHtmlPage(framedAssetUrl(props.uri), fail);
    // oxlint-disable-next-line react/set-state-in-effect -- The grant's URL exists only once the native bridge registers it.
    if (grant) setPage({ attempt, url: grant.url });
    else fail();
    return grant?.close;
  }, [props.uri, attempt]);

  if (NativeOfflinePage === null) return null;
  if (state === "failed") {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title={gt`Preview failed`}
          detail={gt`The file could not be rendered.`}
          actionLabel={gt`Try again`}
          onAction={() => {
            failed.current = false;
            setState("loading");
            setAttempt((value) => value + 1);
          }}
        />
      </View>
    );
  }
  const url = page?.attempt === attempt ? page.url : undefined;
  return (
    <View className="flex-1 bg-card" style={{ paddingTop: top, paddingBottom: bottom }}>
      {url === undefined ? null : (
        <NativeOfflinePage
          style={{ flex: 1 }}
          url={url}
          // WebView also calls a failed load finished.
          onLoaded={() => {
            if (failed.current) return;
            setState((current) => (current === "failed" ? current : "loaded"));
            props.onLoad?.();
          }}
          onFailed={() => {
            failed.current = true;
            setState("failed");
            props.onLoadError?.();
          }}
          onUnavailable={props.onUnavailable}
          onOpenLink={({ nativeEvent }) => {
            // The view reports links to the page's own files only for PDFs.
            if (nativeEvent.url.startsWith(`${url.split("/", 4).join("/")}/`)) {
              return props.onOpenPdf(nativeEvent.url);
            }
            if (
              /^(?:https?|mailto):/i.test(nativeEvent.url) &&
              !stopGuestLoopback(nativeEvent.url)
            ) {
              void tryOpenWebLink(nativeEvent.url, "file-preview");
            }
          }}
        />
      )}
      {state === "loading" ? (
        <View pointerEvents="none" className="absolute inset-0">
          <FilePreviewLoading message={gt`Preparing preview...`} background="card" />
        </View>
      ) : null}
    </View>
  );
}
