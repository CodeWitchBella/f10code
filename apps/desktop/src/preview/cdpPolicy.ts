/**
 * What the server may send to a preview tab's own sessions. The debugger is Electron's, not the
 * tab's: from a page session `Target.attachToTarget` reaches the app window and `Page.navigate` opens
 * `file:` and `chrome:` pages (checked against Electron 44), so this lists what is allowed.
 */
const PAGE_DOMAINS: ReadonlySet<string> = new Set([
  "Accessibility",
  "Animation",
  "CSS",
  "Console",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "DOMStorage",
  "Debugger",
  "Emulation",
  "Fetch",
  "HeapProfiler",
  "IO",
  "Input",
  "Inspector",
  "Log",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Profiler",
  "Runtime",
  "Security",
]);
// Downloads are placed through `Browser.setDownloadBehavior`, which the relay answers itself.
const REFUSED_METHODS: ReadonlySet<string> = new Set(["Page.setDownloadBehavior"]);
const PAGE_URL_PROTOCOLS: ReadonlySet<string> = new Set([
  "about:",
  "blob:",
  "data:",
  "http:",
  "https:",
]);

const isPageUrl = (url: unknown) =>
  typeof url === "string" && URL.canParse(url) && PAGE_URL_PROTOCOLS.has(new URL(url).protocol);

/**
 * Whether the server may debug what the tab shows now. A guest reports no address before its first
 * page. A failed load keeps the address that failed, while its frame shows Chromium's own error page,
 * which holds nothing to read.
 */
export const mayDebugPage = (webContents: Electron.WebContents): boolean => {
  const shown = webContents.getURL();
  const committed = webContents.mainFrame?.url ?? "";
  return (
    (shown === "" || isPageUrl(shown)) &&
    (committed === "" || isPageUrl(committed) || committed.startsWith("chrome-error:"))
  );
};

const LOCAL_URL_PROTOCOLS: ReadonlySet<string> = new Set([
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome:",
  "devtools:",
  "file:",
  "view-source:",
]);

/**
 * Whether a navigation leads to a page of this computer or of Chromium itself. Known before the page
 * exists, unlike `mayDebugPage`; not its opposite, since `mailto:` and app links also start one and
 * leave the page where it is.
 */
export const isLocalPageUrl = (url: string): boolean =>
  URL.canParse(url) && LOCAL_URL_PROTOCOLS.has(new URL(url).protocol);

/** The parameters to forward for a page or child session's command; throws when it is refused. */
export const allowedPageParams = (
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> => {
  // Playwright attaches to the page's own frames and workers, and lets go of those it won't drive.
  if (method === "Target.detachFromTarget") return params;
  if (method === "Target.setAutoAttach") {
    const { filter: _filter, ...rest } = params;
    return { ...rest, flatten: true };
  }
  if (!PAGE_DOMAINS.has(method.split(".", 1)[0]!) || REFUSED_METHODS.has(method)) {
    throw new Error(`Not supported for a desktop preview tab: ${method}`);
  }
  if (method === "Page.navigate" && !isPageUrl(params["url"])) {
    throw new Error("A preview tab opens only web pages.");
  }
  // Chromium lets the page read files named here, as if the person had dropped them.
  if (method === "Input.dispatchDragEvent") {
    const { files: _files, ...data } = (params["data"] ?? {}) as Record<string, unknown>;
    return { ...params, data };
  }
  return params;
};
