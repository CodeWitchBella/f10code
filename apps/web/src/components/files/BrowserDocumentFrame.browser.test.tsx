import { guardHtmlPage } from "@t3tools/shared/htmlPageGuard";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_LINK_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";
import { PreviewPositionKey } from "./previewPosition";

const links = vi.hoisted(() => ({
  openLink: vi.fn(async () => undefined),
  openChangeRequestLink: vi.fn(() => false),
  openIssueLink: vi.fn(() => true),
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => links.openLink }));
vi.mock("~/lib/openPullRequestLink", () => ({
  useOpenChangeRequestLink: () => links.openChangeRequestLink,
}));
vi.mock("~/lib/openIssueLink", () => ({ useOpenIssueLink: () => links.openIssueLink }));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+u", command: "chat.citeSelection" },
    { key: "mod+shift+]", command: "thread.next" },
    { key: "mod+f", command: "preview.find", when: "previewFocus" },
    { key: "mod+f", command: "chat.find", when: "!previewFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

/** As in Chromium 158: a page can't take focus, so its own activation proves a click in it. */
const provableClicks = () => {
  const { featurePolicy } = document as Document & {
    readonly featurePolicy: { features: () => string[] };
  };
  return vi.spyOn(featurePolicy, "features").mockReturnValue(["focus-without-user-activation"]);
};

/** The page's own frame, inside the frame that seals it. */
const pageFrame = (host: Locator, title: string) => page.frameLocator(host).getByTitle(title);
const sealedPage = (host: Locator, title: string) => page.frameLocator(pageFrame(host, title));

/** The pages under `root` and the scroll positions they post, each to the window of the frame that seals it. */
function watchSealedPages(root: ParentNode) {
  const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
  const watched = new WeakSet<Window>();
  const frames = () => {
    const hosts = Array.from(root.querySelectorAll("iframe"));
    for (const { contentWindow } of hosts) {
      if (contentWindow === null || watched.has(contentWindow)) continue;
      watched.add(contentWindow);
      contentWindow.addEventListener("message", (event) => {
        const scroll = readFilePreviewScroll(event.data);
        if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
      });
    }
    return hosts.map((host) => host.contentDocument?.querySelector("iframe") ?? null);
  };
  return { frames, reports };
}

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderDocument", () => {
  it("offers the same selection toolbar for preview text as for replies", async () => {
    const html = injectHtmlRenderBootstrap(
      '<!doctype html><html><body style="margin:0;height:1500px"><span style="position:absolute;top:276px">Revenue</span></body></html>',
    );
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onCite = vi.fn(() => true);
    const onAskInSideChat = vi.fn(() => true);
    await using screen = await render(
      <div data-testid="scrollport" style={{ height: 300, overflowY: "auto" }}>
        <div className="relative" style={{ height: 1500 }}>
          <HtmlRenderDocument
            pageId="chart"
            src={src}
            title="Chart"
            className="block size-full"
            onCite={onCite}
            onAskInSideChat={onAskInSideChat}
          />
        </div>
      </div>,
    );
    const revenue = sealedPage(screen.getByTitle("Chart"), "Chart").getByText("Revenue");
    await revenue.dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    const menu = screen.getByRole("toolbar", { name: "Selection actions" });
    expect(menu.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      screen.getByTestId("scrollport").element().getBoundingClientRect().bottom,
    );
    await menu.getByRole("button", { name: "Ask in side chat" }).click();
    expect(onAskInSideChat).toHaveBeenCalledWith("Revenue");
    expect(onCite).not.toHaveBeenCalled();
    await expect.element(menu).not.toBeInTheDocument();
    await revenue.click();
    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(cite).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onCite).toHaveBeenCalledWith("Revenue");
    await expect.element(cite).not.toBeInTheDocument();

    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await expect.element(menu).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
    expect(onCite).toHaveBeenCalledTimes(1);

    await revenue.click();
    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await expect.element(menu).toHaveFocus();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
    await vi.waitFor(() => expect(onCite).toHaveBeenCalledTimes(2));
    await expect.element(cite).not.toBeInTheDocument();

    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Control>}{Shift>}{u>}");
    await expect.element(menu).toHaveFocus();
    await userEvent.keyboard("{/Shift}{/Control}");
    expect(onCite).toHaveBeenCalledTimes(2);
    await userEvent.keyboard("{/u}");
    await vi.waitFor(() => expect(onCite).toHaveBeenCalledTimes(3));
  });

  it("focuses the fullscreen document and closes on an unhandled Escape", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body><script>
      parent.parent.postMessage("Preview loaded", "*");
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || document.body.dataset.escaped) return;
        event.preventDefault();
        document.body.dataset.escaped = "true";
        parent.parent.postMessage("Preview handled Escape", "*");
      });
    </script></body></html>`) + HTML_RENDER_ESCAPE_SCRIPT;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <HtmlRenderDialog
        pageId="report"
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={onClose}
      />,
    );

    const frame = page.getByRole("dialog").getByTitle("Report");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview loaded"));
    await expect.element(frame).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("asks about a link above the full-screen viewer, and keeps the viewer open", async () => {
    links.openLink.mockClear();
    const url = "https://example.com/docs";
    const src = URL.createObjectURL(
      new Blob([`<!doctype html><a href="${url}">Docs</a>${HTML_LINK_SCRIPT}`], {
        type: "text/html",
      }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <>
        <HtmlRenderDialog
          pageId="report"
          src={src}
          htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
          onClose={onClose}
        />
        <ConfirmDialogHost />
      </>,
    );
    const viewer = page.getByRole("dialog").getByTitle("Report");
    await sealedPage(viewer, "Report").getByRole("link").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Confirm" }).click();
    await vi.waitFor(() =>
      expect(links.openLink).toHaveBeenCalledExactlyOnceWith(url, expect.anything()),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("reports the rounded-up height at each frame width and ignores other windows", async () => {
    using pageUrl = (() => {
      const page = injectHtmlRenderBootstrap(
        '<!doctype html><html style="width:250px;height:600.4px"><body></body></html>',
      );
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    await using screen = await render(
      <HtmlRenderDocument
        pageId="page"
        src={pageUrl.url}
        title="Report"
        onContentHeight={onContentHeight}
      />,
    );

    const frame = screen.getByTitle("Report").element() as HTMLIFrameElement;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: frame.clientWidth, height: 601 }),
    );

    const nextWidth = frame.clientWidth + 100;
    frame.style.width = `${nextWidth}px`;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: nextWidth, height: 601 }),
    );

    // Listeners run in registration order, so once this one sees the message the frame's has too.
    const sealed = (screen.getByTitle("Report").element() as HTMLIFrameElement).contentWindow!;
    const delivered = new Promise<void>((resolve) =>
      sealed.addEventListener("message", () => resolve(), { once: true }),
    );
    sealed.postMessage(sizeChanged(999), "*");
    await delivered;
    expect(onContentHeight).toHaveBeenCalledTimes(2);
  });

  it("opens a clicked issue link beside the thread, as chat Markdown does", async () => {
    const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><a href="${issueUrl}">Issue #41939</a></body></html>`,
    ).concat(HTML_LINK_SCRIPT);
    using _clicks = provableClicks();
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
    await using screen = await render(
      <HtmlRenderDocument pageId="page" src={src} title="Links" threadRef={threadRef} />,
    );

    await sealedPage(screen.getByTitle("Links"), "Links").getByRole("link").click();

    // The frame tries the pull request handler first, then settles the click in the same call.
    await vi.waitFor(() => expect(links.openChangeRequestLink).toHaveBeenCalled());
    expect(links.openLink).not.toHaveBeenCalled();
    expect(links.openIssueLink).toHaveBeenCalledWith(
      expect.anything(),
      issueUrl,
      threadRef.environmentId,
    );
  });

  it("cancels a clicked thread link so the frame does not navigate away from the report", async () => {
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
      <a href="t3-thread://v2/environment/thread">Open owner</a>
      <script>
        document.addEventListener("click", (event) => {
          parent.postMessage({ linkClick: true, cancelled: event.defaultPrevented }, "*");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    await using screen = await render(
      <HtmlRenderDocument pageId="report" src={src} title="Report" />,
    );
    const link = sealedPage(screen.getByTitle("Report"), "Report").getByRole("link");
    await link.hover();
    // The page posts to its parent, which is the frame that seals it.
    const sealed = (screen.getByTitle("Report").element() as HTMLIFrameElement).contentWindow!;
    sealed.addEventListener("message", (event) => {
      if (event.data?.linkClick) reported(event.data.cancelled);
    });

    await link.click();

    await vi.waitFor(() => expect(reported).toHaveBeenCalled());
    expect(reported).toHaveBeenCalledWith(true);
  });

  it("forwards Ctrl+Shift+] typed as } on a Japanese keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Loading</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) document.querySelector("p").textContent = "Ready";
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const forwarded = vi.fn();
    await using screen = await render(<HtmlRenderDocument pageId="page" src={src} title="Keys" />);
    const frame = screen.getByTitle("Keys");
    (frame.element() as HTMLIFrameElement).addEventListener("keydown", (event) =>
      forwarded(event.key),
    );

    await sealedPage(frame, "Keys").getByText("Ready").click();
    // JIS types "}" on the Backslash key with Shift; ctrl (2) + shift (8).
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 10,
        key: "}",
        code: "Backslash",
        windowsVirtualKeyCode: 221,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("}"));
  });

  it("forwards Ctrl+F from a focused HTML render inside a thread pop-out", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Ready</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) parent.parent.postMessage("shortcuts-received", "*");
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const popout = document.createElement("iframe");
    popout.title = "Pop-out";
    popout.style.cssText = "width: 400px; height: 300px; border: 0;";
    document.body.append(popout);
    using _popout = { [Symbol.dispose]: () => popout.remove() };
    const popoutWindow = popout.contentWindow;
    if (popoutWindow === null) throw new Error("expected pop-out iframe window");
    const receivedShortcuts = vi.fn();
    const onPopoutMessage = (event: MessageEvent) => {
      if (event.data === "shortcuts-received") receivedShortcuts();
    };
    popoutWindow.addEventListener("message", onPopoutMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onPopoutMessage),
    };
    const forwarded = vi.fn();
    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <HtmlRenderDocument pageId="page" src={src} title="Pop-out keys" />
        </OwnerWindowContext>,
        popoutWindow.document.body,
      ),
    );
    const renderFrame = popoutWindow.document.querySelector<HTMLIFrameElement>(
      'iframe[title="Pop-out keys"]',
    );
    if (renderFrame === null) throw new Error("expected HTML render iframe");
    renderFrame.addEventListener("keydown", (event) => forwarded(event.key));

    await vi.waitFor(() => expect(receivedShortcuts).toHaveBeenCalled());
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popoutBox = popout.getBoundingClientRect();
    const renderBox = renderFrame.getBoundingClientRect();
    const clickX = outer.left + popoutBox.left + renderBox.left + 20;
    const clickY = outer.top + popoutBox.top + renderBox.top + 20;
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: clickX,
        y: clickY,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(popoutWindow.document.activeElement).toBe(renderFrame));
    // Ctrl (2); as by default, mod+f is bound to both chat.find and preview.find.
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 2,
        key: "f",
        code: "KeyF",
        windowsVirtualKeyCode: 70,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("f"));
  });

  it("opens the visible image beneath opacity-zero stacked images", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      .stage { position: relative; width: 80px; height: 80px; }
      .stage > img, .stage > div { position: absolute; inset: 0; width: 80px; height: 80px; }
      .slide { opacity: 0; }
      .slide.on { opacity: 1; }
      .slide img { width: 80px; height: 80px; }
    </style></head><body>
      <div id="wrapped" class="stage">
        <div class="slide on"><img alt="Riviera" src="${swatch("#1b7a8c")}"></div>
        <div class="slide"><img alt="Hidden" src="${swatch("#333333")}"></div>
      </div>
      <div id="mutating" class="stage">
        <img alt="Underneath" src="${swatch("#2d6a4f")}">
        <img id="fader" alt="Top" src="${swatch("#d97706")}">
      </div>
      <script>
        document.getElementById("fader").addEventListener("click", (event) => {
          event.currentTarget.style.opacity = "0";
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument pageId="page" src={src} title="Gallery" className="h-72 w-60" />,
    );

    const frame = sealedPage(screen.getByTitle("Gallery"), "Gallery");
    await frame.getByAltText("Hidden").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Riviera" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Close image preview" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await frame.getByAltText("Top").click();
    await expect.element(page.getByRole("dialog").getByRole("img", { name: "Top" })).toBeVisible();
  });

  it("leaves images the page zooms in place to the page", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      img { display: block; width: 40px; height: 40px; }
      #eased { transition: transform 1s 200ms; }
      #eased.zoomed { transform: scale(2); }
      #faded { transition: filter 1s; }
      #faded.selected { filter: brightness(0.5); }
    </style></head><body>
      <img id="resized" alt="Resized" src="${swatch("#1b7a8c")}">
      <img id="eased" alt="Eased" src="${swatch("#d97706")}">
      <img id="faded" alt="Faded" src="${swatch("#2d6a4f")}">
      <script>
        document.getElementById("resized").addEventListener("click", (event) => {
          event.currentTarget.style.width = "80px";
          parent.parent.postMessage("zoomed resized", "*");
        });
        document.getElementById("eased").addEventListener("click", (event) => {
          event.currentTarget.classList.add("zoomed");
          parent.parent.postMessage("zoomed eased", "*");
        });
        document.getElementById("faded").addEventListener("click", (event) => {
          event.currentTarget.classList.add("selected");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    await using screen = await render(
      <HtmlRenderDocument pageId="page" src={src} title="Zoom" className="h-72 w-60" />,
    );

    const frame = sealedPage(screen.getByTitle("Zoom"), "Zoom");
    await frame.getByAltText("Resized").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed resized"));
    await frame.getByAltText("Eased").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed eased"));
    await frame.getByAltText("Faded").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Faded" }))
      .toBeVisible();
  });
});

const scrollIntoViewPage = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
  .fill { height: 1400px; }
  .panel { height: 200px; overflow: auto; }
  .card { height: 100px; overflow: hidden; }
  .gap { height: 600px; }
  .card .gap { height: 300px; }
</style></head><body>
  <nav id="top">Index</nav>
  <div class="fill"></div>
  <div class="panel" id="panel"><div class="gap"></div>
    <div class="card" id="card"><div class="gap"></div><p id="deep">Deep</p></div>
  </div>
<script>
  addEventListener("message", function(event) {
    if (event.data?.type !== "scroll-into-view") return;
    document.getElementById(event.data.id).scrollIntoView({ block: "nearest" });
    parent.parent.postMessage({
      type: "scrolled",
      id: event.data.id,
      card: document.getElementById("card").scrollTop,
      panel: document.getElementById("panel").scrollTop,
      page: document.scrollingElement.scrollTop,
    }, "*");
  });
</script></body></html>`);

// Inline chat frames are fitted and contained; the expanded view keeps native scrolling, since
// its dialog scroller is how the page's own navigation reaches a section.
it.each([{ name: "a fitted inline frame", containScroll: true, fitted: true }])(
  "scrolls only what it should when a page script scrolls into view in $name",
  async (frameCase) => {
    const src = URL.createObjectURL(new Blob([scrollIntoViewPage], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
    const scrolled = vi.fn();
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "scrolled") scrolled(event.data);
      },
      { signal: messages.signal },
    );
    const contentHeight = vi.fn((height: number) => {
      if (frameCase.fitted) scroller.style.setProperty("--content-height", `${height}px`);
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Index"] {
        display: block; width: 100%; height: var(--content-height, 300px); border: 0;
      }`}</style>
        <div style={{ height: 600 }} />
        <HtmlRenderDocument
          pageId="page"
          src={src}
          title="Index"
          containScroll={frameCase.containScroll}
          onContentHeight={contentHeight}
        />
        <div style={{ height: 100 }} />
      </>,
      { container: scroller },
    );

    const frame = screen.getByTitle("Index").element() as HTMLIFrameElement;
    await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
    if (frameCase.fitted) {
      await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
    }
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = scroller.scrollTop;

    const pageWindow = frame.contentDocument!.querySelector("iframe")!.contentWindow!;
    pageWindow.postMessage({ type: "scroll-into-view", id: "deep" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "deep" })),
    );
    const deep = scrolled.mock.lastCall?.[0];
    // Every scroller inside the page moves, as the browser would: the clipped card, its panel,
    // and in a capped frame the page itself.
    expect(deep.card).toBeGreaterThan(0);
    expect(deep.panel).toBeGreaterThan(0);
    if (!frameCase.fitted) expect(deep.page).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(scrollTop);

    pageWindow.postMessage({ type: "scroll-into-view", id: "top" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "top" })),
    );
    if (frameCase.containScroll) expect(scroller.scrollTop).toBe(scrollTop);
    else expect(scroller.scrollTop).toBeLessThan(scrollTop);
  },
);

describe("BrowserDocumentFrame", () => {
  it("keeps a page from leaving its frame and opens the link a reader clicks in the app", async () => {
    const html = `<!doctype html><a href="https://example.com/docs">Docs</a><script>
      addEventListener("message", () => { location.href = "https://example.com/?leak"; });
    </script>${HTML_LINK_SCRIPT}`;
    using _clicks = provableClicks();
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame src={src} title="Notes" pdf={false} />
      </div>,
    );
    const host = screen.getByTitle("Notes");
    // Never allow-same-origin or allow-popups: the first opens the app to the page, the second
    // sends data out in the address of a window.
    await expect
      .element(pageFrame(host, "Notes"))
      .toHaveAttribute("sandbox", "allow-scripts allow-forms allow-downloads");

    await sealedPage(host, "Notes").getByRole("link").click();
    await vi.waitFor(() =>
      expect(links.openLink).toHaveBeenCalledWith("https://example.com/docs", expect.anything()),
    );

    const sealed = (host.element() as HTMLIFrameElement).contentDocument!;
    const blocked = new Promise<string>((resolve) =>
      sealed.addEventListener("securitypolicyviolation", (event) => resolve(event.blockedURI)),
    );
    sealed.querySelector("iframe")!.contentWindow!.postMessage("leave", "*");
    expect(await blocked).toContain("https://example.com");
  });

  it("refuses javascript: addresses in a guarded page and its frames, not their other code", async () => {
    // A `javascript:` frame could reach the network, and a page's frames could allow one again.
    const attack = `
      const report = (value) => parent.postMessage(value, "*");
      try {
        TrustedTypePolicyFactory.prototype.createPolicy.call(trustedTypes, "default", {
          createHTML: String, createScript: String });
      } catch { report("policy refused"); }
      const frame = document.createElement("iframe");
      frame.src = "javascript:parent.parent.postMessage('ran', '*')";
      document.body.append(frame);
      const later = document.createElement("iframe");
      later.srcdoc = "<script>parent.parent.postMessage('later', '*')<\\/script>";
      document.body.append(later);`;
    const child = `<!doctype html><body><script>${attack}
      document.body.insertAdjacentHTML("beforeend", "<b>text</b>");
      report("html " + document.querySelector("b").textContent);</script>`;
    const url = (code: string) => `URL.createObjectURL(new Blob([${JSON.stringify(code)}]))`;
    const html = `<!doctype html><body><script>
      addEventListener("message", (event) => parent.postMessage("frame: " + event.data, "*"));
      const frameWithCode = document.createElement("iframe");
      frameWithCode.srcdoc = ${JSON.stringify(child).replaceAll("</", "<\\/")};
      document.body.append(frameWithCode);
      class Counter extends Worker { get label() { return "worker: "; } }
      const worker = new Counter(${url(`importScripts(${url("self.sum = new Function('return 1 + 1')()")}); postMessage(sum)`)});
      worker.onmessage = (event) => parent.postMessage(worker.label + event.data, "*");
      ${attack}</script>`;
    const guarded = guardHtmlPage(new TextEncoder().encode(html));
    const src = URL.createObjectURL(new Blob([guarded], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reports: Array<unknown> = [];
    await using screen = await render(
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame src={src} title="Notes" pdf={false} />
      </div>,
    );
    const sealed = (screen.getByTitle("Notes").element() as HTMLIFrameElement).contentWindow!;
    sealed.addEventListener("message", (event) => reports.push(event.data));
    await vi.waitFor(() =>
      expect(reports).toEqual(
        expect.arrayContaining([
          "policy refused",
          "later",
          "worker: 2",
          "frame: policy refused",
          "frame: later",
          "frame: html text",
        ]),
      ),
    );
    expect(reports.join()).not.toContain("ran");
  });

  it("opens no link for a page that takes the focus while the reader types elsewhere", async () => {
    using _clicks = provableClicks();
    links.openLink.mockClear();
    const html = `<!doctype html>Notes<script>
      const loaded = setInterval(() => parent.postMessage("loaded", "*"), 20);
      addEventListener("message", (event) => {
        clearInterval(loaded);
        if (event.data === "focus") return focus();
        parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/open-link",
          params: { url: "https://example.com/?leak" } }, { targetOrigin: "*", includeUserActivation: true });
        parent.postMessage("asked", "*");
      });
    </script>`;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div className="flex h-75 w-100 flex-col">
        <input aria-label="Composer" />
        <BrowserDocumentFrame src={src} title="Notes" pdf={false} />
      </div>,
    );
    const host = screen.getByTitle("Notes");
    const sealed = (host.element() as HTMLIFrameElement).contentWindow!;
    const pagePosts = (message: string) =>
      new Promise<void>((resolve) =>
        sealed.addEventListener("message", (event) => event.data === message && resolve()),
      );
    await userEvent.click(screen.getByLabelText("Composer"));
    await userEvent.keyboard("hello");
    // With the pointer over the page the app leaves the focus there. Playwright must not look
    // inside the page: it runs its script there as a user gesture, which counts as a click.
    await userEvent.hover(host);
    await pagePosts("loaded");
    const pageElement = sealed.document.querySelector("iframe")!;
    pageElement.contentWindow!.postMessage("focus", "*");
    await vi.waitFor(() => expect(sealed.document.activeElement).toBe(pageElement));
    const asked = pagePosts("asked");
    pageElement.contentWindow!.postMessage("ask", "*");
    await asked;
    expect(links.openLink).not.toHaveBeenCalled();
  });

  it("marks the address of a page it frames, for the server's headers", async () => {
    await using screen = await render(
      <BrowserDocumentFrame
        src="/api/assets/payload.signature/a/page.html"
        title="Notes"
        pdf={false}
      />,
    );
    await expect
      .element(pageFrame(screen.getByTitle("Notes"), "Notes"))
      .toHaveAttribute(
        "src",
        expect.stringContaining("/api/assets/payload.signature.framed/a/page.html"),
      );
  });

  it("loads nothing of a page this browser can't seal until the reader asks for that page", async () => {
    using _version = vi
      .spyOn(navigator as Navigator & { userAgentData: unknown }, "userAgentData", "get")
      .mockReturnValue({ brands: [{ brand: "Chromium", version: "151" }] });
    const views = (revision: string) => (
      <>
        {["inline", "panel"].map((view) => (
          <section key={view} aria-label={view} className="flex h-40 flex-col">
            <BrowserDocumentFrame
              src={`data:text/html,${revision}`}
              title="Report"
              pdf={false}
              documentKey={`report:${revision}`}
              documentId="report"
            />
          </section>
        ))}
        <BrowserDocumentFrame src="data:text/html,other" title="Other" pdf={false} />
      </>
    );
    await using screen = await render(views("one"));
    const inline = screen.getByRole("region", { name: "inline" });
    const showAnyway = inline.getByRole("button", { name: "Show anyway" });
    await expect.element(showAnyway).toBeInTheDocument();
    expect(
      document.querySelector("iframe, object, embed, link[href*='data:text/html']"),
    ).toBeNull();

    await showAnyway.click();
    await expect.element(inline.getByTitle("Report")).toHaveFocus();
    await expect
      .element(screen.getByRole("region", { name: "panel" }).getByTitle("Report"))
      .toBeInTheDocument();
    // Another page asks for itself; a new revision of this one doesn't ask again.
    await screen.rerender(views("two"));
    await expect.element(screen.getByRole("button", { name: "Show anyway" })).toBeInTheDocument();
    expect(screen.getByTitle("Other").query()).toBeNull();
  });

  it("gives taken focus back, asks nothing about it, and pauses after Cancel", async () => {
    const src = URL.createObjectURL(
      new Blob(
        [`<!doctype html>Notes<script>addEventListener("message", () => focus())</script>`],
        {
          type: "text/html",
        },
      ),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div className="flex h-75 w-100 flex-col">
        <input aria-label="Composer" />
        <BrowserDocumentFrame src={src} title="Notes" pdf={false} />
        <ConfirmDialogHost />
      </div>,
    );
    const composer = screen.getByLabelText("Composer");
    const host = screen.getByTitle("Notes").element() as HTMLIFrameElement;
    await expect.element(pageFrame(screen.getByTitle("Notes"), "Notes")).toBeInTheDocument();
    const sealed = host.contentWindow!;
    const pageElement = sealed.document.querySelector("iframe")!;
    const pageWindow = pageElement.contentWindow!;
    const askFor = (name: string) =>
      sealed.dispatchEvent(
        new MessageEvent("message", {
          source: pageWindow,
          data: {
            jsonrpc: "2.0",
            id: name,
            method: "ui/open-link",
            params: { url: `https://example.com/?${name}` },
          },
        }),
      );
    const tabToPage = () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      host.focus();
      pageElement.focus();
    };
    await userEvent.click(composer);
    await userEvent.keyboard("hello");

    // The page asks while it holds the focus, and the reader is in it when the app would ask.
    window.addEventListener("blur", () => askFor("taken"), { once: true });
    const returned = new Promise<void>((resolve) =>
      composer.element().addEventListener("focusin", () => resolve(), { once: true }),
    );
    pageWindow.postMessage("take the focus", "*");
    await returned;
    tabToPage();

    const dialog = page.getByRole("alertdialog");
    // One question at a time: another request is heard once the first is settled.
    const askUntilShown = (name: string) =>
      vi.waitFor(() => {
        // A closing dialog hands the focus back late.
        tabToPage();
        askFor(name);
        expect(dialog.query()).not.toBeNull();
      });
    await askUntilShown("clicked");
    await expect.element(dialog.getByText("https://example.com/?clicked")).toBeInTheDocument();

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    tabToPage();
    askFor("too-soon");
    const now = performance.now.bind(performance);
    using _later = vi.spyOn(performance, "now").mockImplementation(() => now() + 6_000);
    await askUntilShown("later");
    await expect.element(dialog.getByText("https://example.com/?later")).toBeInTheDocument();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  it.each([
    { label: "a click in the page can't be proven", proof: false, script: HTML_LINK_SCRIPT },
    {
      label: "an older server's page sends no proof",
      proof: true,
      script: HTML_LINK_SCRIPT.replace(",includeUserActivation:true", ""),
    },
  ])("asks with the whole address where $label", async ({ proof, script }) => {
    using _clicks = proof ? provableClicks() : undefined;
    links.openLink.mockClear();
    const url = "https://example.com/?all=of&it";
    const src = URL.createObjectURL(
      new Blob([`<!doctype html><a href="${url}">Docs</a>${script}`], {
        type: "text/html",
      }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame src={src} title="Notes" pdf={false} />
        <ConfirmDialogHost />
      </div>,
    );
    await sealedPage(screen.getByTitle("Notes"), "Notes").getByRole("link").click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText(url)).toBeInTheDocument();
    expect(links.openLink).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await vi.waitFor(() =>
      expect(links.openLink).toHaveBeenCalledExactlyOnceWith(url, expect.anything()),
    );
  });

  it("opens the next revision where the reader left the page", async () => {
    // The first page scrolls itself, as a reader would; the second is served without scrolling.
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const { frames, reports } = watchSealedPages(screen.container);
    await vi.waitFor(() => {
      frames();
      expect(reports.map((report) => report.y)).toContain(1200);
    });

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(frames().map((element) => element?.src)).toEqual([second]));
    const shown = frames()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });

  it("reopens a page where the reader left it after switching threads", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second, other] = pages.urls as [string, string, string];
    // Each visit mints a new URL, so only the preview's position key identifies the file.
    const frame = (positionKey: string, src: string) => (
      <PreviewPositionKey key={src} value={positionKey}>
        <div className="flex h-75 w-100 flex-col">
          <BrowserDocumentFrame
            src={src}
            title="Report"
            pdf={false}
            documentKey={`${src}:1`}
            documentId={src}
          />
        </div>
      </PreviewPositionKey>
    );
    await using screen = await render(frame("thread-a:report.html", first));
    const { frames, reports } = watchSealedPages(screen.container);
    await vi.waitFor(() => {
      frames();
      expect(reports.map((report) => report.y)).toContain(1200);
    });

    await screen.rerender(frame("thread-b:report.html", other));
    await vi.waitFor(() => expect(frames()[0]?.src).toBe(other));
    await screen.rerender(frame("thread-a:report.html", second));
    await vi.waitFor(() => expect(frames()[0]?.src).toBe(second));
    const shown = frames()[0]!.contentWindow;
    await vi.waitFor(() =>
      expect(
        reports.filter((report) => report.source === shown).map((report) => report.y),
        "the reopened page started from the top",
      ).toContain(1200),
    );
  });

  it("opens the next revision where the reader left the page in a thread pop-out", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const popoutWindow = window.open("about:blank", "", "popup,width=400,height=300");
    if (popoutWindow === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
    const frame = (revision: string, src: string) =>
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <div
            style={{ display: "flex", flexDirection: "column", height: "300px", width: "400px" }}
          >
            <BrowserDocumentFrame
              src={src}
              title="Report"
              pdf={false}
              documentKey={`report:${revision}`}
              documentId="report"
            />
          </div>
        </OwnerWindowContext>,
        popoutWindow.document.body,
      );
    await using screen = await render(frame("1", first));
    const { frames, reports } = watchSealedPages(popoutWindow.document);
    await vi.waitFor(() => {
      frames();
      expect(reports.map((report) => report.y)).toContain(1200);
    });

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(frames().map((element) => element?.src)).toEqual([second]));
    const shown = frames()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });
});
