import { useAtomValue } from "@effect/atom-react";
import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import {
  framedAssetUrl,
  HTML_NATIVE_LINK_SCRIPT,
  HTML_NATIVE_REMOVE_WEBRTC_SCRIPT,
} from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { File } from "expo-file-system";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { canShowOfflineHtmlPage, OfflineHtmlPage } from "./OfflineHtmlPage";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { PdfPreview } from "../../components/PdfPreview";
import { ControlPill } from "../../components/ui/ControlPill";
import { useHardwareBack } from "../../lib/backHandler";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { isPdfPreviewUri } from "../../lib/pdfPreview";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useStopGuestLoopback } from "../../lib/guestLoopback";

interface LoadHandlers {
  readonly onLoad?: (() => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
}

/** Null when the web view can load the file by its URL. */
const localHtmlAtom = Atom.family((uri: string) =>
  Atom.make(
    Effect.promise(() => new File(uri).bytes().then(decodeUndeclaredUtf8Html, () => null)),
  ).pipe(Atom.withLabel("local-html-preview")),
);

export function WorkspaceFileWebPreview(props: LoadHandlers & { readonly uri: string | null }) {
  const gt = useGT();
  const [strictUri, setStrictUri] = useState<string | null>(null);
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  const uri = props.uri;
  if (uri !== strictUri && !isPdfPreviewUri(uri) && canShowOfflineHtmlPage(uri)) {
    return (
      <PdfLinks key={uri}>
        {(openPdf) => (
          <OfflineHtmlPage
            uri={uri}
            onUnavailable={() => setStrictUri(uri)}
            onOpenPdf={openPdf}
            onLoad={props.onLoad}
            onLoadError={props.onLoadError}
          />
        )}
      </PdfLinks>
    );
  }
  // WKWebView reads a local page that declares no encoding as Windows-1252; Android assumes UTF-8.
  if (Platform.OS === "ios" && uri.startsWith("file:")) {
    return <LocalHtmlPreview key={uri} {...props} uri={uri} />;
  }
  return <DocumentWebPreview key={uri} {...props} uri={uri} />;
}

function LocalHtmlPreview(props: LoadHandlers & { readonly uri: string }) {
  const gt = useGT();
  const html = useAtomValue(localHtmlAtom(props.uri));
  if (AsyncResult.isInitial(html)) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  return <DocumentWebPreview {...props} html={AsyncResult.getOrElse(html, () => null)} />;
}

/** The document itself, or another file its asset token covers. */
function isOwnPage(url: string, documentUri: string): boolean {
  const files = /^.*?\/api\/assets\/[^/]+\//.exec(documentUri)?.[0];
  if (files !== undefined && url.startsWith(files)) return true;
  return url.split("#", 1)[0] === documentUri.split("#", 1)[0];
}

/** A page whose links to its own PDFs open over it, with a way back. */
function PdfLinks(props: { readonly children: (openPdf: (uri: string) => void) => ReactNode }) {
  const headerInset = useContentTopInset();
  const gt = useGT();
  const [linkedPdf, setLinkedPdf] = useState<string | null>(null);

  useHardwareBack(linkedPdf !== null, () => {
    setLinkedPdf(null);
    return true;
  });

  return (
    <View className="relative flex-1 bg-card">
      {linkedPdf ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <PdfPreview key={linkedPdf} uri={linkedPdf} />
          <SafeAreaView edges={["bottom"]} className="border-t border-border px-4 py-2">
            <ControlPill
              label={gt`Back to document`}
              variant="pill"
              onPress={() => setLinkedPdf(null)}
            />
          </SafeAreaView>
        </View>
      ) : null}
      <View className="flex-1" style={linkedPdf ? { display: "none" } : undefined}>
        {props.children(setLinkedPdf)}
      </View>
    </View>
  );
}

function DocumentWebPreview(
  props: LoadHandlers & { readonly uri: string; readonly html?: string | null },
) {
  const headerInset = useContentTopInset();
  if (isPdfPreviewUri(props.uri)) {
    return (
      <View className="flex-1" style={{ paddingTop: headerInset }}>
        <PdfPreview uri={props.uri} />
      </View>
    );
  }
  return <PdfLinks>{(openPdf) => <StrictWebPreview {...props} onOpenPdf={openPdf} />}</PdfLinks>;
}

function StrictWebPreview(
  props: LoadHandlers & {
    readonly uri: string;
    readonly html?: string | null;
    readonly onOpenPdf: (uri: string) => void;
  },
) {
  const headerInset = useContentTopInset();
  const gt = useGT();
  const stopGuestLoopback = useStopGuestLoopback();
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const uri = framedAssetUrl(props.uri);
  const webView = useRef<WebView<object>>(null);
  // Android ends a load that failed as well.
  const failed = useRef(false);
  const handleLoadError = (url: string, description?: string) => {
    failed.current = true;
    setLoadProgress(0);
    setLoadError(description || gt`The file could not be rendered.`);
    // A page linked from the file can fail too, and must not reload the file.
    if (!url || url.split("#", 1)[0] === uri.split("#", 1)[0]) props.onLoadError?.();
  };
  const cutLoad = useCutWebViewLoad(handleLoadError);

  return (
    <>
      <WebView
        ref={webView}
        source={props.html == null ? { uri } : { html: props.html, baseUrl: uri }}
        // react-native-webview defaults to "never", which starts the page under the header.
        contentInsetAdjustmentBehavior="automatic"
        decelerationRate={webViewDecelerationRate}
        originWhitelist={["*"]}
        allowsBackForwardNavigationGestures
        allowsFullscreenVideo
        allowsInlineMediaPlayback
        injectedJavaScriptBeforeContentLoaded={HTML_NATIVE_REMOVE_WEBRTC_SCRIPT}
        injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
        injectedJavaScript={HTML_NATIVE_LINK_SCRIPT}
        // A page can navigate without a tap, so only its own files load here.
        onShouldStartLoadWithRequest={(request) => {
          if (request.isTopFrame === false) return true;
          if (!isOwnPage(request.url, uri)) return false;
          // The WebView can't show one, and a tapped link asks for a window.
          return !isPdfPreviewUri(request.url);
        }}
        // The WebView only asks for a window after a tap.
        onOpenWindow={(event) => {
          const url = event.nativeEvent.targetUrl;
          // The page's own files carry its private address, so they stay in this view.
          if (isOwnPage(url, uri)) {
            if (isPdfPreviewUri(url)) return props.onOpenPdf(url);
            webView.current?.injectJavaScript(`location.assign(${JSON.stringify(url)});true;`);
            return;
          }
          // As in the Nitro app: no phone calls or other apps from a page.
          if (/^(?:https?|mailto):/i.test(url) && !stopGuestLoopback(url)) {
            void tryOpenWebLink(url, "file-preview");
          }
        }}
        startInLoadingState
        onLoadProgress={(event) => {
          cutLoad.handleLoadProgress(event);
          setLoadProgress(event.nativeEvent.progress);
        }}
        onLoadStart={() => {
          cutLoad.handleLoadStart();
          failed.current = false;
          setLoadProgress(0.05);
          setLoadError(null);
        }}
        onLoad={(event) => {
          if (!event.nativeEvent.loading && !failed.current) props.onLoad?.();
        }}
        onLoadEnd={() => {
          cutLoad.handleLoadEnd();
          setLoadProgress(0);
        }}
        onError={(event) => handleLoadError(event.nativeEvent.url, event.nativeEvent.description)}
        onHttpError={(event) => handleLoadError(event.nativeEvent.url)}
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center bg-card">
            <AppActivityIndicator />
          </View>
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
      <View pointerEvents="box-none" className="absolute inset-x-0" style={{ top: headerInset }}>
        {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
        {loadError ? (
          <View className="border-b border-border bg-card px-4 py-2">
            <Text className="text-xs font-t3-bold text-foreground">
              <T>Preview failed</T>
            </Text>
            <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">{loadError}</Text>
          </View>
        ) : null}
      </View>
    </>
  );
}
