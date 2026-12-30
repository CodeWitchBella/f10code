import { recordServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestShareSummary } from "@t3tools/contracts/guestShare";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, thread, screen } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  thread: { guestShare: null as ThreadGuestShareSummary | null, pendingGuestMessageCount: 0 },
  screen: { command: vi.fn(), staysOpen: false },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Share: {},
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: (prevent: boolean) => {
    screen.staysOpen = prevent;
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }) => atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => ({ value: true }) } },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellAtom: () => ({
      get value() {
        return { ...thread };
      },
    }),
  },
  threadEnvironment: {},
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => screen.command }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

const environmentId = EnvironmentId.make("test");

it.each(["expired", "revoked", "replaced"] as const)(
  "shows a created link until it is %s, also before the list has it and after a guest joined",
  async (change) => {
    const share = {
      id: GuestShareId.make("created"),
      linkOpen: true,
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
    };
    const url = "https://env.t3.test/guest#invite";
    thread.guestShare = null;
    screen.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
    vi.useFakeTimers();
    vi.setSystemTime(0);
    recordServerClock(environmentId, { serverTimeMs: 0, requestedAtMs: 0, receivedAtMs: 0 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSheet = () =>
      root.render(
        <ThreadGuestShareSheet
          route={{ params: { environmentId, threadId: ThreadId.make("thread") } }}
        />,
      );
    const press = (label: string) =>
      act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)!
          .click(),
      );
    try {
      await act(renderSheet);
      expect(screen.staysOpen).toBe(false);
      await press("Create link");
      expect(container.textContent).toContain(url);
      expect(screen.staysOpen).toBe(true);
      await press("Copy");
      expect(screen.staysOpen).toBe(false);

      thread.guestShare = { ...share, guestName: "Sam" };
      await act(renderSheet);
      expect(container.textContent).toContain(url);

      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(1000));
      } else {
        thread.guestShare =
          change === "revoked"
            ? { ...share, linkOpen: false }
            : { ...share, id: GuestShareId.make("other") };
        await act(renderSheet);
      }
      expect(container.textContent).not.toContain(url);
      expect(container.textContent).toContain("This link no longer works");
      expect(container.textContent).toContain("Create link");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      screen.command.mockReset();
    }
  },
);
