import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

type OpenWindow = (event: { nativeEvent: { targetUrl: string } }) => void;

const webView = vi.hoisted(() => ({
  shouldStartLoad: null as ShouldStartLoad | null,
  openWindow: null as OpenWindow | null,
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
    readonly onShouldStartLoadWithRequest: ShouldStartLoad;
    readonly onOpenWindow: OpenWindow;
  }) => {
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
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = webView.shouldStartLoad!;

  for (const url of [
    "https://example.com/?leak",
    "https://example.com/leak.pdf",
    "http://192.168.1.20:3773/",
  ]) {
    expect(shouldStartLoad({ url, isTopFrame: true }), url).toBe(false);
  }
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  await act(async () => {});
  expect(openURL).not.toHaveBeenCalled();

  webView.openWindow!({ nativeEvent: { targetUrl: "tel:123" } });
  webView.openWindow!({ nativeEvent: { targetUrl: "https://example.com/" } });
  await act(async () => {});
  expect(openURL.mock.calls).toEqual([["https://example.com/"]]);
});
