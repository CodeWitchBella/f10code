import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

type OpenWindow = (event: { nativeEvent: { targetUrl: string } }) => void;

const webView = vi.hoisted(() => ({
  uri: null as string | null,
  shouldStartLoad: null as ShouldStartLoad | null,
  openWindow: null as OpenWindow | null,
  injectJavaScript: vi.fn(),
}));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    Platform: { OS: "android" },
    Linking: { openURL },
  };
});
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    readonly ref: { current: unknown };
    readonly source: { readonly uri: string };
    readonly onShouldStartLoadWithRequest: ShouldStartLoad;
    readonly onOpenWindow: OpenWindow;
  }) => {
    props.ref.current = webView;
    webView.uri = props.source.uri;
    webView.shouldStartLoad = props.onShouldStartLoadWithRequest;
    webView.openWindow = props.onOpenWindow;
    return null;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("./OfflineHtmlPage", () => ({
  canShowOfflineHtmlPage: () => false,
  OfflineHtmlPage: () => null,
}));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("keeps the page to its own files and opens tapped links in the system browser", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const issued = "http://192.168.1.20:3773/api/assets/abc.sig/report.html?token=t";
  // The address the server answers with the headers that keep the page offline.
  const documentUri = "http://192.168.1.20:3773/api/assets/abc.sig.framed/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={issued} />));
  expect(webView.uri).toBe(documentUri);
  const shouldStartLoad = webView.shouldStartLoad!;

  for (const url of [
    "https://example.com/?leak",
    "https://example.com/leak.pdf",
    "http://192.168.1.20:3773/",
  ]) {
    expect(shouldStartLoad({ url, isTopFrame: true }), url).toBe(false);
  }
  // Not even its own PDF: a page could reopen the viewer after every "Back to document".
  expect(shouldStartLoad({ url: documentUri.replace("report.html", "own.pdf") })).toBe(false);
  const sameServer = "http://192.168.1.20:3773/api/assets/abc.sig.framed/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  await act(async () => {});
  expect(openURL).not.toHaveBeenCalled();

  webView.openWindow!({ nativeEvent: { targetUrl: "tel:123" } });
  webView.openWindow!({ nativeEvent: { targetUrl: "https://example.com/" } });
  // The page's own files would hand its private address to the browser.
  webView.openWindow!({ nativeEvent: { targetUrl: sameServer } });
  expect(webView.injectJavaScript.mock.calls).toEqual([
    [expect.stringContaining(`location.assign("${sameServer}")`)],
  ]);
  await act(async () => {});
  expect(openURL.mock.calls).toEqual([["https://example.com/"]]);
});
