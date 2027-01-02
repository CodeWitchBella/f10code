import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    pairEncrypted: vi.fn(async (): Promise<{ ok: boolean; error: string | null }> => ({
      ok: false,
      error: null,
    })),
    confirm:
      vi.fn<
        (request: {
          title: string;
          message?: string;
          onConfirm: () => void;
          onCancel: () => void;
        }) => void
      >(),
    catalogAtom: {},
    openedLinkAtom: {},
    openedLink: null as { id: string; link: string } | null,
    catalogEntries: new Map<string, unknown>(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
    readClipboard: vi.fn(async () => ""),
    writeClipboard: vi.fn(async (_text: string) => true),
    clipboardListeners: new Set<() => void>(),
  },
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === harness.catalogAtom
      ? { entries: harness.catalogEntries }
      : atom === harness.openedLinkAtom
        ? harness.openedLink
        : null,
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: harness.catalogAtom },
}));
vi.mock("./openedPairingLink", () => ({ openedPairingLinkAtom: harness.openedLinkAtom }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("expo-clipboard", () => ({
  getStringAsync: harness.readClipboard,
  setStringAsync: harness.writeClipboard,
  addClipboardListener: (listener: () => void) => {
    harness.clipboardListeners.add(listener);
    return { remove: () => harness.clipboardListeners.delete(listener) };
  },
}));
vi.mock("expo-device", () => ({ modelName: "Pixel 8" }));
vi.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: harness.confirm }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  pairEnvironmentEncrypted: harness.pairEncrypted,
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("refuses a direct pairing link and address without sending anything", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", true);
  const direct = "http://100.82.53.91:3773/pair#token=test-pairing-code";
  const refusal = "F10 only connects end-to-end encrypted";

  for (const params of [undefined, { pairingUrl: direct }]) {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ConnectionsNewRouteScreen route={{ params }} />));
      const link = container.querySelector<HTMLInputElement>('input[aria-label="Link"]')!;
      expect(container.querySelector('input[aria-label="Code"]')).toBeNull();
      expect(link.value).toBe("");
      expect(container.textContent?.includes(refusal)).toBe(params !== undefined);

      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          link,
          direct,
        );
        link.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.click();
      });
      expect(container.textContent).toContain(refusal);
      expect(harness.connectPress).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  }
});

const ENCRYPTED_LINK =
  "https://f10.example.com/pair#token=23456789ABCD&env=6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f&sig=AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA&kem=Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g";

it("pairs from the whole encrypted link and asks before replacing a pairing, except on Pair again", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const environmentId = "6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f";
  const paste = async (params: Record<string, string> | undefined, copyAfterPaste = false) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params }} />));
    const link = container.querySelector<HTMLInputElement>("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        link,
        ENCRYPTED_LINK,
      );
      link.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // The address and code are gone, so the link's keys can't be dropped by splitting it.
    expect(container.querySelector('input[aria-label="Address"]')).toBeNull();
    expect(container.querySelector('input[aria-label="Code"]')).toBeNull();
    if (copyAfterPaste) for (const listener of harness.clipboardListeners) listener();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.click();
    });
    act(() => root.unmount());
  };

  try {
    await paste(undefined);
    expect(harness.pairEncrypted).toHaveBeenLastCalledWith({
      pairingLink: ENCRYPTED_LINK,
      label: "Pixel 8",
    });
    expect(harness.connectPress).not.toHaveBeenCalled();
    // The pasted link's code may be spent even though pairing failed; iOS asks before a read.
    expect(harness.writeClipboard).toHaveBeenLastCalledWith("");
    expect(harness.readClipboard).not.toHaveBeenCalled();

    // Something copied since the paste is the user's, not the link: it stays.
    harness.writeClipboard.mockClear();
    await paste(undefined, true);
    expect(harness.pairEncrypted).toHaveBeenCalledTimes(2);
    expect(harness.writeClipboard).not.toHaveBeenCalled();

    harness.catalogEntries.set(environmentId, {
      target: { _tag: "RtcConnectionTarget", environmentId, label: "Desk" },
    });
    harness.pairEncrypted.mockClear();
    await paste(undefined);
    expect(harness.confirm).toHaveBeenCalledOnce();
    expect(harness.pairEncrypted).not.toHaveBeenCalled();

    await paste({ routeFor: environmentId, pairAgain: "revoked" });
    expect(harness.confirm).toHaveBeenCalledOnce();
    expect(harness.pairEncrypted).toHaveBeenLastCalledWith({
      pairingLink: ENCRYPTED_LINK,
      label: "Pixel 8",
      expectedEnvironmentId: environmentId,
      replaceRtcPairing: true,
    });
  } finally {
    harness.catalogEntries.clear();
  }
});

it("always asks before it pairs from a link that opened the app, and never swaps the user's own link for one", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  const environmentId = "6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f";
  const second = ENCRYPTED_LINK.replace("23456789ABCD", "3456789ABCDE");
  const saved = (_tag: string) => ({
    target: { _tag, environmentId, label: "Desk", connectionId: "desk" },
  });
  const container = document.createElement("div");
  let root = createRoot(container);
  let openedLinks = 0;
  const open = (link: string | null, params: object = {}) => {
    if (link !== null) harness.openedLink = { id: String(++openedLinks), link };
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{
            params: { ...params, ...(link === null ? {} : { opened: harness.openedLink!.id }) },
          }}
        />,
      ),
    );
  };
  const submit = () =>
    act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.click();
    });
  const paste = () => {
    const input = container.querySelector<HTMLInputElement>("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        ENCRYPTED_LINK,
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const reset = () => {
    act(() => root.unmount());
    root = createRoot(container);
    harness.catalogEntries.clear();
    harness.pairEncrypted.mockClear();
    harness.confirm.mockClear();
  };

  try {
    // Whatever the form was opened for, and whatever is saved under the id the link claims.
    for (const [route, params, title, replaceRtcPairing] of [
      [null, {}, "Pair with 6f1d2c3b…?", false],
      ["BearerConnectionTarget", {}, "Pair with Desk?", false],
      ["BearerConnectionTarget", { routeFor: environmentId }, "Pair with Desk?", false],
      [
        "BearerConnectionTarget",
        { routeFor: environmentId, pairAgain: "direct" },
        "Pair with Desk?",
        false,
      ],
      [
        "RtcConnectionTarget",
        { routeFor: environmentId, pairAgain: "revoked" },
        "Replace the encrypted pairing for Desk?",
        true,
      ],
    ] as const) {
      reset();
      if (route !== null) harness.catalogEntries.set(environmentId, saved(route));
      open(ENCRYPTED_LINK, params);
      await submit();
      expect(harness.pairEncrypted).not.toHaveBeenCalled();
      expect(harness.confirm).toHaveBeenCalledOnce();
      const dialog = harness.confirm.mock.lastCall![0];
      expect(dialog.title).toBe(title);
      expect(dialog.message).toContain("opened from outside the app");
      expect(dialog.message!.includes("claims to be for Desk")).toBe(route !== null);
      expect(dialog.message!.includes("removes the saved direct connection")).toBe(
        route === "BearerConnectionTarget" && "routeFor" in params,
      );
      harness.catalogEntries.clear();
      await act(async () => dialog.onConfirm());
      expect(harness.pairEncrypted).toHaveBeenCalledExactlyOnceWith({
        pairingLink: ENCRYPTED_LINK,
        label: "Pixel 8",
        ...("routeFor" in params ? { expectedEnvironmentId: environmentId } : {}),
        ...(replaceRtcPairing ? { replaceRtcPairing } : {}),
      });
    }

    // The link can't pass a name of its choice off as the computer's.
    reset();
    open(ENCRYPTED_LINK.replace(environmentId, "Desk"));
    expect(container.textContent).not.toContain("Desk");
    await submit();
    expect(harness.confirm.mock.lastCall![0].title).toBe("Pair with a new computer?");

    // The dialog asks about one link, so another waits until it is closed.
    reset();
    open(ENCRYPTED_LINK);
    await submit();
    await submit();
    expect(harness.confirm).toHaveBeenCalledOnce();
    open(second);
    expect(container.textContent).toContain("Another pairing link was opened but not used");
    act(() => harness.confirm.mock.lastCall![0].onCancel());
    open(second);
    expect(container.textContent).not.toContain("Another pairing link was opened but not used");
    await submit();
    await act(async () => harness.confirm.mock.lastCall![0].onConfirm());
    expect(harness.pairEncrypted).toHaveBeenCalledExactlyOnceWith({
      pairingLink: second,
      label: "Pixel 8",
    });

    // A link that arrives while the user's own one pairs changes neither it nor its failure.
    reset();
    harness.openedLink = null;
    open(null);
    paste();
    const running = Promise.withResolvers<{ ok: boolean; error: string }>();
    harness.pairEncrypted.mockReturnValueOnce(running.promise);
    await submit();
    open(second);
    await act(async () => running.resolve({ ok: false, error: "No answer" }));
    expect(container.textContent).toContain("No answer");
    expect(container.textContent).toContain("Another pairing link was opened but not used");
    await submit();
    expect(harness.confirm).not.toHaveBeenCalled();
    expect(harness.pairEncrypted).toHaveBeenCalledTimes(2);
    expect(harness.pairEncrypted).toHaveBeenLastCalledWith({
      pairingLink: ENCRYPTED_LINK,
      label: "Pixel 8",
    });
    // It also shows beside the failure when nothing is pairing.
    harness.pairEncrypted.mockResolvedValueOnce({ ok: false, error: "No answer" });
    reset();
    open(null);
    paste();
    await submit();
    expect(container.textContent).not.toContain("Another pairing link was opened");
    open(second);
    expect(container.textContent).toContain("No answer");
    expect(container.textContent).toContain("Another pairing link was opened but not used");
  } finally {
    act(() => root.unmount());
    harness.catalogEntries.clear();
    harness.openedLink = null;
  }
});

it("asks for the code a link lacks, flags a typo before pairing, and still asks about an opened link", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pairEncrypted.mockClear();
  harness.confirm.mockClear();
  const codeless = ENCRYPTED_LINK.replace("token=23456789ABCD&", "");
  harness.openedLink = { id: "codeless", link: codeless };
  const container = document.createElement("div");
  const root = createRoot(container);
  const submit = () => container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const type = (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    act(() =>
      root.render(<ConnectionsNewRouteScreen route={{ params: { opened: "codeless" } }} />),
    );
    expect(submit().disabled).toBe(true);
    type("2345-6789");
    await act(async () => submit().click());
    expect(container.textContent).toContain("That isn't a pairing code");
    expect(harness.confirm).not.toHaveBeenCalled();

    type("2345-6789-abcd");
    await act(async () => submit().click());
    expect(harness.pairEncrypted).not.toHaveBeenCalled();
    await act(async () => harness.confirm.mock.lastCall![0].onConfirm());
    expect(harness.pairEncrypted).toHaveBeenCalledExactlyOnceWith({
      pairingLink: codeless,
      pairingCode: "2345-6789-abcd",
      label: "Pixel 8",
    });
  } finally {
    act(() => root.unmount());
    harness.openedLink = null;
  }
});
