import { create } from "zustand";

/** The first Chromium whose `Connection-Allowlist` also stops WebRTC, preconnect and lookups. */
const SEALING_CHROMIUM = 152;

interface BrowserEngine {
  readonly userAgent: string;
  /** Missing on plain `http://` addresses, and sometimes without brands. */
  readonly userAgentData?:
    | {
        readonly brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
      }
    | undefined;
  /** `document.featurePolicy`, which only Chromium has: extensions let Firefox claim to be Chrome. */
  readonly hasFeaturePolicy: boolean;
}

/**
 * Whether this browser keeps a sealed page off the network. By version, not by testing for the
 * header: Firefox 162 with it switched on passes such a test and still leaks. When Firefox may
 * join is in docs/internals/05_remote.md.
 */
export function canSealPages(engine: BrowserEngine): boolean {
  if (!engine.hasFeaturePolicy) return false;
  const version =
    engine.userAgentData?.brands.find(({ brand }) => brand === "Chromium")?.version ??
    /Chrome\/(\d+)/.exec(engine.userAgent)?.[1];
  return Number.parseInt(version ?? "", 10) >= SEALING_CHROMIUM;
}

const thisBrowserSealsPages = () =>
  canSealPages({
    userAgent: navigator.userAgent,
    userAgentData: (navigator as Pick<BrowserEngine, "userAgentData">).userAgentData,
    hasFeaturePolicy: "featurePolicy" in document,
  });

// Kept in memory only, so every page asks again after a restart.
const useShownPages = create<{ readonly pageIds: ReadonlySet<string> }>(() => ({
  pageIds: new Set(),
}));

/** Whether a page must not load yet: this browser can't seal it and the reader hasn't asked for it. */
export function usePageHeldBack(pageId: string): boolean {
  const shown = useShownPages((state) => state.pageIds.has(pageId));
  return !shown && !thisBrowserSealsPages();
}

let focusOnLoad: string | null = null;

export function showPageAnyway(pageId: string) {
  focusOnLoad = pageId;
  useShownPages.setState(({ pageIds }) => ({ pageIds: new Set(pageIds).add(pageId) }));
}

/** The button that showed the page is gone, so its keyboard focus moves on to the page. */
export function focusShownPage(pageId: string, host: HTMLElement | null) {
  if (host === null || focusOnLoad !== pageId) return;
  focusOnLoad = null;
  // Unless the reader has gone elsewhere while the page's address was on its way.
  if (host.ownerDocument.activeElement?.contains(host)) host.focus({ preventScroll: true });
}
