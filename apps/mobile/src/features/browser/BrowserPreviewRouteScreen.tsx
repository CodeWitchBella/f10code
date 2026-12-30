import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useContentTopInset } from "../../components/ui/useBarInset";

import { useAppForeground } from "../../lib/appState";

import { useThreadServerBrowserTabs } from "../../state/preview";
import { usePreparedConnection } from "../../state/session";
import { useIsVmThread } from "../../state/threadFiles";
import { EmptyState } from "../../components/ui/EmptyState";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { BrowserTabMenu } from "./BrowserTabMenu";
import { useCanOpenVmTabs, useOpenVmTab, useVmBrowserSupported, useVmServers } from "./vmBrowser";
import { PreviewBlockedNotice } from "../vm-access/PageBlockedNotice";
import { VmPageFailed, VmServersPage } from "./VmServersPage";
import {
  browserTabFor,
  browserTabTitle,
  browserTabUrl,
  latestBrowserTab,
  previewUrlOrNull,
} from "./browserTabs";
import {
  PreviewStreamWebView,
  type PreviewPictureInPictureState,
  type PreviewStreamRef,
} from "./PreviewStreamWebView";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

type BrowserPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId?: string;
}>;

export function BrowserPreviewRouteScreen({ route }: BrowserPreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim()) {
    return <BrowserUnavailableScreen onClose={onClose} />;
  }
  return (
    <BrowserPreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      initialTabId={route.params.tabId ?? null}
      onClose={onClose}
    />
  );
}

function BrowserUnavailableScreen({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ paddingTop: contentTopInset, paddingBottom: insets.bottom }}
    >
      <SheetHeader
        title={gt({ context: "screen title" })`Browser`}
        onClose={onClose}
        accessibilityLabel={gt`Close browser`}
      />
    </View>
  );
}

function BrowserPreviewScreen({
  environmentId,
  threadId,
  initialTabId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialTabId: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { themeVariables } = useAppearancePreferences();
  const prepared = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [canControl, setCanControl] = useState(false);
  const streamRef = useRef<PreviewStreamRef>(null);
  const { tabs, loaded } = useThreadServerBrowserTabs({ environmentId, threadId, enabled: true });
  const threadRef = { environmentId, threadId };
  const vmThread = useIsVmThread(threadRef);
  const vmBrowser = useVmBrowserSupported(threadRef);
  const canOpen = useCanOpenVmTabs(threadRef);
  const openVmTab = useOpenVmTab();
  const [startPage, setStartPage] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const selected = tabs.find((entry) => entry.tabId === selectedTabId);
  // Kept after the tab closes: its snapshot, which names the opener, is gone by then.
  const [lastShown, setLastShown] = useState<{
    readonly tabId: string;
    readonly openerTabId: string | undefined;
  } | null>(null);
  // A tab just opened may not be in the list yet, or closed before it was. Meanwhile the one that is
  // shown stays, or the next tap could land on another.
  const shown =
    selected ??
    tabs.find((entry) => entry.tabId === lastShown?.tabId) ??
    // A popup that closed gives way to the page that opened it.
    tabs.find((entry) => entry.tabId === lastShown?.openerTabId) ??
    latestBrowserTab(tabs);
  if (shown && lastShown?.tabId !== shown.tabId)
    setLastShown({ tabId: shown.tabId, openerTabId: shown.openerTabId });
  // A tab without an address has nothing to stream; the VM's servers are what it could open.
  const showsServers = vmBrowser && (startPage || !shown || shown.navStatus._tag === "Idle");
  const tab = showsServers ? null : shown;
  const servers = useVmServers(showsServers && focused && foreground ? threadRef : null);
  const pdfUri =
    // A VM's page names its own address, so it could name one of the environment's files.
    tab?.navStatus._tag === "Success" && !tab.vm
      ? previewPdfAssetUrl(tab.navStatus.url, httpBaseUrl)
      : null;
  const tabId = tab?.tabId ?? null;
  // Only a tab that was shown gives way, not one that is still to come.
  if (tabId !== null && tabId !== selectedTabId && selectedTabId === lastShown?.tabId) {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(tabId);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the focused route through the navigator once the thread has no browser tabs left
  useEffect(() => {
    if (focused && loaded && tabs.length === 0 && !vmThread) onClose();
  }, [focused, loaded, tabs.length, vmThread, onClose]);
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) Dialog.alert(resolveMessage(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setStartPage(false);
    setSelectedTabId(next);
  };
  const openInVm = (url: string) => {
    if (opening !== null) return;
    const existing = startPage ? undefined : browserTabFor(tabs, url);
    if (existing) return selectTab(existing.tabId);
    setOpening(url);
    void openVmTab(threadRef, url)
      .then((opened) => {
        if (opened !== null) selectTab(opened);
      })
      .finally(() => setOpening(null));
  };
  const live = (focused && foreground) || pictureInPicture.active;

  const ready = streaming && canControl;
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  const showPictureInPicture =
    // Android WebView cannot play video in picture in picture.
    Platform.OS === "ios" &&
    pictureInPicture.supported &&
    (pictureInPicture.active || pdfUri === null);

  return (
    // The route spans the Duo's rail, so the screen insets its own sides.
    <SafeAreaView
      edges={["left", "right"]}
      style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        key={tab ? `address:${tab.tabId}` : "address"}
        scrollsUnderBar={false}
        bar={{
          url: tab ? browserTabUrl(tab) : "",
          editable: showsServers ? canOpen && opening === null : ready,
          reloadable: ready,
          canGoBack: ready && (tab?.canGoBack ?? false),
          onClose,
          onBack: () => command({ type: "history", delta: -1 }),
          onReload: () => command({ type: "reload" }),
          onSubmit: (value) => {
            const url = previewUrlOrNull(value);
            if (url === null)
              Dialog.alert(
                resolveMessage(msg("Could not open this address")),
                resolveMessage(msg("Enter an http or https URL.")),
              );
            else if (showsServers) openInVm(url);
            else command({ type: "navigate", url });
          },
          trailing: (
            <>
              {showPictureInPicture ? (
                <ControlPill
                  icon={{
                    ios: pictureInPicture.active ? "pip.exit" : "pip.enter",
                    android: "visibility",
                  }}
                  accessibilityLabel={
                    pictureInPicture.active ? gt`Exit picture in picture` : gt`Picture in picture`
                  }
                  onPress={() => streamRef.current?.togglePictureInPicture()}
                />
              ) : null}
              {tabs.length > (showsServers ? 0 : 1) ? (
                <Menu
                  accessible
                  accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  accessibilityRole="button"
                  actions={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, resolveMessage),
                    subtitle: browserTabUrl(entry),
                    state: entry.tabId === tabId ? "on" : "off",
                  }))}
                  onPressAction={({ nativeEvent }) => selectTab(nativeEvent.event)}
                >
                  <ControlPill
                    icon="square.on.square"
                    accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  />
                </Menu>
              ) : null}
              {tab ? (
                <BrowserTabMenu
                  environmentId={environmentId}
                  tab={tab}
                  streaming={streaming}
                  onPaste={ready ? () => streamRef.current?.paste() : undefined}
                  onForward={
                    ready && tab.canGoForward
                      ? () => command({ type: "history", delta: 1 })
                      : undefined
                  }
                  onNewTab={vmBrowser && canOpen ? () => setStartPage(true) : undefined}
                  onReleaseControl={ready ? () => command({ type: "releaseControl" }) : undefined}
                />
              ) : null}
            </>
          ),
        }}
      >
        {({ onScrollDirection }) =>
          showsServers ? (
            <VmServersPage
              servers={servers}
              canOpen={canOpen}
              opening={opening}
              onOpen={openInVm}
            />
          ) : vmThread && !vmBrowser ? (
            <View className="flex-1 justify-center">
              <EmptyState
                variant="plain"
                title={gt`Not available`}
                detail={gt`This environment can't open the servers in a thread's VM.`}
              />
            </View>
          ) : tab ? (
            live ? (
              <>
                <PreviewStreamWebView
                  key={`stream:${tab.tabId}`}
                  environmentId={environmentId}
                  threadId={threadId}
                  tabId={tab.tabId}
                  pdfUri={pdfUri}
                  ref={streamRef}
                  interactive
                  background={themeVariables["--color-sheet-solid"]}
                  onPictureInPicture={onPictureInPicture}
                  onStreamingChange={setStreaming}
                  onScrollDirection={onScrollDirection}
                  onPopup={selectTab}
                  onControl={(control) => setCanControl(control?.controller === "you")}
                />
                {tab.vm && tab.navStatus._tag === "LoadFailed" ? (
                  <VmPageFailed
                    url={tab.navStatus.url}
                    description={tab.navStatus.description}
                    onReload={ready ? () => command({ type: "reload" }) : undefined}
                  />
                ) : null}
                {tab.vm ? (
                  <PreviewBlockedNotice
                    threadRef={threadRef}
                    onAllowed={() => command({ type: "reload" })}
                  />
                ) : null}
              </>
            ) : (
              <View className="flex-1" />
            )
          ) : (
            <View className="flex-1 items-center justify-center">
              {focused && foreground ? (
                <AppActivityIndicator color={themeVariables["--color-icon"]} />
              ) : null}
            </View>
          )
        }
      </BrowserChrome>
    </SafeAreaView>
  );
}
