# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your T3 Code session.

- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with T3 Code's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)). It runs on the server's machine, also for [VM threads](./vm-threads.md), whose pages it draws only inside Chromium's sandbox; `T3CODE_SERVER_BROWSER_SANDBOX=0` doesn't change that. In the [Flatpak](./flatpak.md) the desktop app draws the preview itself, hidden and sandboxed, and downloads nothing.
- **VM threads**: Pages and local images are read from the VM, from `/workspace` and `/tmp`. In the agent's preview, a page can load from HTTPS hosts on the project's [network allowlist](./vm-threads.md#network-allowlist), without your network credentials. A thread stores at most 200 visuals and 250 MiB.
- **No network**: Except in the preview of a VM thread, a visual can't load or send anything by itself, in the agent's preview or in the thread. Web fonts, CDN scripts, and remote images don't load, so agents embed what a page needs. Links you click still open in your browser. Where T3 Code can't tell a click in the page from other activity (Firefox, Safari and older Chromium), it first shows you the whole address, since a page can put what it knows into one. Links and frames with a `javascript:` address do nothing.
- **Show anyway**: Only the desktop app and Chrome, Edge and other Chromium browsers from version 152 can fully block a page's network access. In Firefox, Safari and older Chromium, a card takes the place of each visual, and nothing of the page loads until you select **Show anyway**. From then on the page could send what it contains to other sites. Your choice counts for that one visual, also in full screen, until you close or reload T3 Code. HTML files and attachments ask the same way. A project's HTML file can also read the web pages, scripts, styles, PDFs, images, audio and video in its folder and below, so it could send those too, and your choice also covers later versions of the file. The mobile apps show no card. A computer running an older version doesn't ask the browser for the block, so its pages show without a card: update it first.

## MCP apps

F10 Code's Linux releases don't show MCP apps yet. The desktop app and paired devices reach the server over an [end-to-end encrypted connection](./remote-access-encrypted.md), which doesn't carry them. The tool calls themselves work. The rest of this section is for connections that show apps.

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date T3 servers).

- **Safety**: T3 Code asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Network**: An app may reach only the web addresses its MCP server lists for it. The desktop app and Chromium browsers from version 152 enforce this, with one gap: a listed address can forward the app to another one. The app is then stopped. Apps can't use WebRTC (direct audio, video or data connections) there.
- **Why no card**: MCP apps never ask with **Show anyway**, unlike an agent's HTML pages. The maker of an MCP app already has the data the app gets, because the maker's server handles the tool call. In Firefox, Safari, older Chromium browsers and the mobile apps, which can't fully block a page's network access, an app that loads code or content from others could still pass that data on to someone else.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.
