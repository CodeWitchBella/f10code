import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { mobileLoopbackBridge } from "../../rtc/mobileLoopbackBridge";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";
import { useStopGuestLoopback } from "../../lib/guestLoopback";

export function EpubFilePreview(props: {
  readonly uri: string | null;
  readonly name: string;
  readonly onLoad?: () => void;
  readonly onLoadError?: () => void;
}) {
  const gt = useGT();
  const stopGuestLoopback = useStopGuestLoopback();
  const header = useContentTopInset();
  const bottom = useContentBottomInset();
  const bridge = props.uri ? mobileLoopbackBridge() : undefined;
  const rtc = props.uri !== null && bridge?.environmentOf(props.uri) !== undefined;
  const [reader, setReader] = useState<{
    readonly uri: string;
    readonly lost: number;
    readonly url: string;
  } | null>(null);
  const [lost, setLost] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold the RTC reader's loopback grant while the viewer shows it and revoke it on close.
  useEffect(() => {
    if (!rtc || !props.uri) return;
    // A forgotten grant (the bridge's port changed) re-opens under a fresh URL.
    const grant = bridge?.openEpubReader(props.uri, props.name, () => setLost((n) => n + 1));
    // oxlint-disable-next-line react/set-state-in-effect -- The grant's URL exists only once the native bridge registers it.
    setReader({ uri: props.uri, lost, url: grant?.url ?? "" });
    return grant?.close;
  }, [bridge, rtc, props.uri, props.name, lost]);
  const [failed, setFailed] = useState(false);
  const handleLoadError = () => {
    setFailed(true);
    props.onLoadError?.();
  };
  const cutLoad = useCutWebViewLoad(handleLoadError);
  if (!props.uri) return <FilePreviewLoading message={gt`Loading file...`} />;
  // On RTC routes the reader runs under loopback grants that serve only it and this file.
  const rtcUrl = reader?.uri === props.uri && reader.lost === lost ? reader.url : undefined;
  const url = rtc ? rtcUrl : epubPreviewUrl(props.uri, props.name);
  if (url === undefined) return <FilePreviewLoading message={gt`Loading file...`} />;
  if (!url || failed) {
    return (
      <View className="flex-1 bg-sheet" style={{ paddingTop: header }}>
        <FilePreviewNotice title={gt`No preview for this file`}>
          {gt`The file could not be rendered.`}
        </FilePreviewNotice>
      </View>
    );
  }
  const page = url.split("#", 1)[0];
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ flex: 1, paddingTop: header, paddingBottom: bottom }}
    >
      <WebView
        source={{ uri: url }}
        originWhitelist={["*"]}
        accessibilityLabel={props.name}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowFileAccess={false}
        mixedContentMode="never"
        textZoom={100}
        injectedJavaScript={
          'window.ReactNativeWebView.postMessage(document.getElementById("t3-epub-preview") ? "ready" : "unavailable"); true;'
        }
        onMessage={(event) => {
          if (event.nativeEvent.data === "unavailable") setFailed(true);
        }}
        onShouldStartLoadWithRequest={(request) =>
          request.url === "about:srcdoc" ||
          request.url === "about:blank" ||
          request.url.split("#", 1)[0] === page
        }
        onOpenWindow={(event) => {
          const url = event.nativeEvent.targetUrl;
          if (!stopGuestLoopback(url)) void tryOpenWebLink(url, "file-preview");
        }}
        onLoadStart={cutLoad.handleLoadStart}
        onLoadProgress={cutLoad.handleLoadProgress}
        onLoad={(event) => void (event.nativeEvent.loading || props.onLoad?.())}
        onLoadEnd={cutLoad.handleLoadEnd}
        onError={handleLoadError}
        onHttpError={(event) => {
          if (event.nativeEvent.url.split("#", 1)[0] === page) handleLoadError();
        }}
        startInLoadingState
        renderLoading={() => <FilePreviewLoading message={gt`Loading file...`} />}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
