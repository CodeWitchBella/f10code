// The guest page's own entry. It starts none of the app: no router of the app's pages, no saved
// environments, no Service Worker, so what a guest link opens can't mix with the user's own things.
import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

import { startClientAppearance } from "./clientAppearance";
import { GuestPage, type GuestLinkProblem } from "./components/guest/GuestPage";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { AnchoredToastProvider, ToastProvider } from "./components/ui/toast";
import { type GuestAddress, guestAddress } from "./guest/guestAddress";
import { guestDialBudgets } from "./guest/guestDialBudget";
import { guestKeyStore, isForLink } from "./guest/guestKeyStore";
import { type GuestLinkSession, makeGuestLinkSession } from "./guest/guestSession";
import { guestTabs } from "./guest/guestTabs";
import { guestTransport } from "./guest/guestTransport";
import { hostedNtfyRefusal } from "./hostedApp";
import { useBroadcastMode } from "./hooks/useBroadcastMode";
import { syncBrowserChromeTheme } from "./hooks/useTheme";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";
import { guardDomAgainstPageTranslation } from "./lib/pageTranslationGuard";
import { syncDocumentPinchZoomAttribute } from "./lib/pinchZoom";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";

async function openGuestLink(address: GuestAddress): Promise<GuestLinkSession | GuestLinkProblem> {
  const parsed = address.fragment === null ? null : parseRtcPairingLink(address.fragment);
  if (parsed !== null && parsed._tag !== "Guest") return "damaged";
  const shareId = parsed?.shareId ?? address.shareId;
  if (shareId === null) return "missing";
  // Without storage the link still works, for as long as this tab stays open.
  const stored = await guestKeyStore.get(shareId, Date.now()).catch(() => null);
  const access = stored !== null && parsed !== null && !isForLink(stored, parsed) ? null : stored;
  if (access === null && parsed === null) return "missing";
  const signaling = access?.pins.nt ?? parsed?.fragment.nt;
  if (signaling !== undefined && hostedNtfyRefusal(signaling) !== null) return "other_signaling";
  return makeGuestLinkSession({
    shareId,
    link: parsed,
    access,
    store: guestKeyStore,
    transport: guestTransport,
    budgets: guestDialBudgets(shareId),
    tabs: guestTabs(shareId),
  });
}

function GuestRoot({ link }: { readonly link: GuestLinkSession | GuestLinkProblem }) {
  useBroadcastMode(window);
  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <SharedTooltipProvider>
          <GuestPage link={link} />
        </SharedTooltipProvider>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);
syncDocumentPinchZoomAttribute();
guardDomAgainstPageTranslation();
startClientAppearance();
startI18n();
// Pasting another guest link into this tab changes only the fragment, which loads nothing.
window.addEventListener("hashchange", () => window.location.reload());

export const startup = Promise.all([openGuestLink(guestAddress!), whenLocaleReady()]).then(
  async ([link]) => {
    if (chunkLoadState.reloadScheduled) return;
    // The timeline's rows expect a router. This one has a single page and leaves the address alone.
    const router = createRouter({
      routeTree: createRootRoute({ component: () => <GuestRoot link={link} /> }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <I18nProvider>
          <AppAtomRegistryProvider>
            <RouterProvider router={router} />
          </AppAtomRegistryProvider>
        </I18nProvider>
      </React.StrictMode>,
    );
    window.requestAnimationFrame(syncBrowserChromeTheme);
  },
);
