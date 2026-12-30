import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RtcHttpExecutor } from "@t3tools/client-runtime/rtc";
import { makeStreamResponse } from "@t3tools/client-runtime/rtc";
import type { F10BridgeEvent, F10Rtc } from "@t3tools/mobile-f10-rtc-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { loopbackResponseHead, makeLoopbackBridge, scrubLoopbackUrls } from "./loopbackBridge";

const ENV = "env-1" as EnvironmentId;
const SECRET = "A".repeat(22);

function fakeRtc() {
  let onReady = () => {};
  let secrets = 0;
  let port = 4100;
  const queue: Array<F10BridgeEvent> = [];
  const responded: Array<{ request: number; status: number; headers: string }> = [];
  const chunks: Array<string> = [];
  const ended: Array<{ request: number; error: boolean }> = [];
  const rtc = {
    bridgeStart: vi.fn((ready: () => void) => {
      onReady = ready;
      return port;
    }),
    bridgeStop: vi.fn(async () => undefined),
    bridgeTakeEvents: vi.fn(() => queue.splice(0)),
    bridgeRegister: vi.fn(() => String.fromCharCode(65 + secrets++).repeat(22)),
    bridgeUnregister: vi.fn(),
    bridgeRespond: vi.fn((request: number, status: number, headers: string) => {
      responded.push({ request, status, headers });
    }),
    bridgeChunk: vi.fn((_request: number, data: ArrayBuffer, offset: number, length: number) => {
      chunks.push(new TextDecoder().decode(new Uint8Array(data, offset, length)));
    }),
    bridgeEnd: vi.fn((request: number, error: boolean) => ended.push({ request, error })),
  };
  const emit = (...events: Array<Partial<F10BridgeEvent>>) => {
    queue.push(...(events as Array<F10BridgeEvent>));
    onReady();
  };
  const setPort = (value: number) => {
    port = value;
  };
  return { rtc: rtc as unknown as F10Rtc, fns: rtc, emit, responded, chunks, ended, setPort };
}

function fakeExecutor(body: string, headers: Record<string, string>, status = 200) {
  const requests: Array<{ path: string; headers: Array<[string, string]> }> = [];
  const executor: RtcHttpExecutor = {
    request: async (request) => {
      requests.push({ path: request.path, headers: [...(request.headers ?? [])] as never });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      });
      return makeStreamResponse(stream, { status, headers: new Headers(headers) });
    },
    socket: () => {
      throw new Error("unused");
    },
    closed: () => false,
  };
  return { executor, requests };
}

function setup() {
  const fake = fakeRtc();
  const listeners = new Set<(foreground: boolean) => void>();
  let foreground = true;
  const bridge = makeLoopbackBridge(fake.rtc, {
    current: () => foreground,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const setForeground = (value: boolean) => {
    foreground = value;
    for (const listener of listeners) listener(value);
  };
  return { ...fake, bridge, setForeground };
}

/** The bridge's promise chains (executor head, body reads, start/stop) are a few microtasks deep. */
const settle = async () => {
  for (let turn = 0; turn < 16; turn += 1) await Promise.resolve();
};

describe("loopbackResponseHead", () => {
  const base = `http://127.0.0.1:4100/${SECRET}/`;

  it("drops cookies and CORS, and sandboxes environment documents without scripts", () => {
    const head = loopbackResponseHead({
      status: 200,
      headers: [
        ["content-type", "image/svg+xml"],
        ["set-cookie", "a=b"],
        ["access-control-allow-origin", "*"],
        ["Access-Control-Expose-Headers", "etag"],
        ["cache-control", "max-age=60"],
      ],
      kind: "env",
      base,
      path: "/api/assets/t/a.svg",
    });
    expect(head).toEqual({
      status: 200,
      headers:
        "content-type: image/svg+xml\r\ncache-control: max-age=60\r\nContent-Security-Policy: sandbox; default-src 'self' data: blob:\r\nX-DNS-Prefetch-Control: off\r\nConnection-Allowlist: (response-origin)",
    });
  });

  it("leaves render grants' CSP to the native bridge, drops their CORS and keeps them offline", () => {
    expect(
      loopbackResponseHead({
        status: 200,
        headers: [
          ["content-type", "text/html"],
          ["access-control-allow-origin", "*"],
          ["access-control-allow-methods", "GET"],
          ["connection-allowlist", "(*)"],
        ],
        kind: "render",
        base,
        path: "/index.html",
      }).headers,
    ).toBe(
      "content-type: text/html\r\nX-DNS-Prefetch-Control: off\r\nConnection-Allowlist: (response-origin)",
    );
    const hosts = '(response-origin "https://api.example.com/*")';
    const vmPage = (vmPage: boolean, ...allowlists: ReadonlyArray<string>) =>
      loopbackResponseHead({
        status: 200,
        headers: [
          ["content-type", "text/html"],
          ...allowlists.map((value): [string, string] => ["connection-allowlist", value]),
        ],
        kind: "render",
        base,
        path: "/index.html",
        vmPage,
      }).headers;
    const open = vmPage(true, hosts);
    expect(open).toContain(`Connection-Allowlist: ${hosts}`);
    // Its own policy: an allowed host's page, framed, would have a network without these limits.
    expect(open).toMatch(/Content-Security-Policy: .*frame-src blob: data:;/);
    for (const closed of [
      vmPage(false, hosts),
      vmPage(true, hosts, hosts),
      vmPage(true, '(response-origin "https://*/*")'),
      vmPage(true),
    ]) {
      expect(closed).toBe(
        "content-type: text/html\r\nX-DNS-Prefetch-Control: off\r\nConnection-Allowlist: (response-origin)",
      );
    }
    // On an answer that shows no document the header crashes Chromium 152.
    const empty = loopbackResponseHead({
      status: 204,
      headers: [["content-type", "text/html"]],
      kind: "render",
      base,
      path: "/index.html",
    });
    expect(empty.headers).not.toContain("Connection-Allowlist");
  });

  it("refuses redirects that leave the secret's prefix", () => {
    const redirect = (location: string) =>
      loopbackResponseHead({
        status: 302,
        headers: [["location", location]],
        kind: "env",
        base,
        path: "/api/assets/t/a/b.png",
      }).status;
    expect(redirect("c.png")).toBe(302);
    expect(redirect("/api/assets/t/c.png")).toBe(502);
    expect(redirect("https://example.com/")).toBe(502);
    expect(redirect("../../../../x")).toBe(302);
    expect(redirect("../../../../../x")).toBe(502);
    const revalidated = loopbackResponseHead({
      status: 304,
      headers: [["etag", 'W/"1"']],
      kind: "reader",
      base,
      path: "/epub-preview-sandbox.js",
    });
    expect(revalidated.status).toBe(304);
  });
});

describe("makeLoopbackBridge", () => {
  it("serves read-only asset loads from the attached executor, a chunk per pull", async () => {
    const { bridge, emit, responded, chunks, ended, fns } = setup();
    const { executor, requests } = fakeExecutor("hello", { "content-type": "image/png" });
    const baseUrl = bridge.service.baseUrl(ENV);
    expect(baseUrl).toBe(`http://127.0.0.1:4100/${SECRET}/`);
    const onReady = vi.fn();
    bridge.service.attach(ENV, executor, onReady);
    await settle();
    expect(onReady).toHaveBeenLastCalledWith(true);
    // Attached before the idle stop ran: the first listener stays.
    expect(fns.bridgeStart).toHaveBeenCalledTimes(1);
    expect(fns.bridgeStop).not.toHaveBeenCalled();

    emit({
      kind: "request",
      request: 1,
      method: "GET",
      secretKind: "env",
      scope: ENV,
      path: "/api/assets/tok/a.png?x=1",
      range: "bytes=0-",
    });
    await settle();
    expect(requests).toEqual([
      { path: "/api/assets/tok/a.png?x=1", headers: [["range", "bytes=0-"]] },
    ]);
    expect(responded).toEqual([{ request: 1, status: 200, headers: "content-type: image/png" }]);
    emit({ kind: "pull", request: 1 });
    await settle();
    emit({ kind: "pull", request: 1 });
    await settle();
    expect(chunks).toEqual(["hello"]);
    expect(ended).toEqual([{ request: 1, error: false }]);
  });

  it("answers 404 off the allowlist and 503 without an executor", async () => {
    const { bridge, emit, responded, ended } = setup();
    bridge.service.baseUrl(ENV);
    emit(
      { kind: "request", request: 1, secretKind: "env", scope: ENV, path: "/api/orchestration" },
      {
        kind: "request",
        request: 2,
        secretKind: "env",
        scope: ENV,
        path: "/api/assets/t/%2e%2e/x",
      },
      { kind: "request", request: 3, secretKind: "env", scope: ENV, path: "/api/assets/t/a.png" },
    );
    await settle();
    expect(responded.map((r) => r.status)).toEqual([404, 404, 503]);
    expect(ended.map((e) => e.request)).toEqual([1, 2, 3]);
  });

  it("gives agent HTML a grant of its own that reaches only its token's prefix", async () => {
    const { bridge, emit, responded } = setup();
    const { executor, requests } = fakeExecutor("<p>", { "content-type": "text/html" });
    const base = bridge.service.baseUrl(ENV);
    bridge.service.attach(ENV, executor, () => {});
    await settle();
    const url = bridge.renderUrl(`${base}api/assets/tok/dir/index.html?v=1#top`);
    expect(url).toBe(`http://127.0.0.1:4100/${"B".repeat(22)}/dir/index.html?v=1#top`);
    expect(bridge.renderUrl(`${base}api/assets/tok/other.html`)).toMatch(/\/B{22}\/other\.html$/);
    expect(bridge.renderUrl("https://example.com/a.html")).toBe("https://example.com/a.html");
    // A VM thread's page never shares the grant of a page that must stay offline.
    expect(bridge.renderUrl(`${base}api/assets/tok/dir/index.html`, true)).toMatch(/\/C{22}\//);

    const scope = `${ENV}\n/api/assets/tok/`;
    emit(
      { kind: "request", request: 1, secretKind: "render", scope, path: "/dir/style.css" },
      { kind: "request", request: 2, secretKind: "render", scope, path: "/../../other/x" },
    );
    await settle();
    expect(requests.map((r) => r.path)).toEqual(["/api/assets/tok/dir/style.css"]);
    expect(responded.map((r) => [r.request, r.status])).toEqual([
      [2, 404],
      [1, 200],
    ]);
  });

  it("serves the EPUB reader's code under one cached grant and each book under its own", async () => {
    const { bridge, emit, responded, fns } = setup();
    const { executor, requests } = fakeExecutor("x", {
      "content-type": "text/html",
      "access-control-allow-origin": "*",
    });
    const base = bridge.service.baseUrl(ENV);
    bridge.service.attach(ENV, executor, () => {});
    await settle();
    const noop = () => {};
    expect(bridge.openEpubReader("https://example.com/api/assets/tok/a.epub", "a", noop)).toBe(
      undefined,
    );
    const first = bridge.openEpubReader(
      `${base}api/assets/tok/Book.epub?v=1`,
      "Book #1.epub",
      noop,
    )!;
    const second = bridge.openEpubReader(`${base}api/assets/tok/Other.epub`, "Other", noop)!;
    const [statics, bookA, bookB] = ["B", "C", "D"].map((c) => c.repeat(22));
    const origin = "http://127.0.0.1:4100/";
    const bookAUrl = `${origin}${bookA}/api/assets/tok/Book.epub?v=1`;
    expect(first.url).toBe(
      `${origin}${statics}/epub-preview.html?book=${bookA}#${new URLSearchParams({ file: bookAUrl, name: "Book #1.epub" })}`,
    );
    expect(second.url.startsWith(`${origin}${statics}/epub-preview.html?book=${bookB}#`)).toBe(
      true,
    );
    expect(fns.bridgeRegister.mock.calls).toEqual([
      ["env", ENV],
      ["render", `${ENV}\nreader`],
      ["render", `${ENV}\nbook 1`],
      ["render", `${ENV}\nbook 2`],
    ]);

    const ask = (scope: string, path: string) => ({
      kind: "request" as const,
      secretKind: "render" as const,
      scope,
      path,
    });
    const asks = [
      ask(`${ENV}\nreader`, `/epub-preview.html?book=${bookA}`),
      ask(`${ENV}\nreader`, "/epub-preview-sandbox.js"),
      ask(`${ENV}\nreader`, "/assets/reader-AbCd1234.js"),
      ask(`${ENV}\nbook 1`, "/api/assets/tok/Book.epub?v=1"),
      ask(`${ENV}\nreader`, "/epub-preview.html"),
      ask(`${ENV}\nreader`, `/epub-preview.html?book=${statics}`),
      ask(`${ENV}\nreader`, "/api/assets/tok/Book.epub?v=1"),
      ask(`${ENV}\nreader`, "/assets/reader-AbCd1234.js.map"),
      ask(`${ENV}\nreader`, "/assets/../api/projects"),
      ask(`${ENV}\nreader`, "/index.html"),
      ask(`${ENV}\nbook 1`, "/api/assets/tok/Book.epub"),
      ask(`${ENV}\nbook 1`, "/api/assets/tok/Other.epub"),
      ask(`${ENV}\nbook 1`, "/epub-preview-sandbox.js"),
      ask(`${ENV}\nbook 2`, "/api/assets/tok/Book.epub?v=1"),
    ];
    emit(...asks.map((event, index) => ({ ...event, request: index + 1 })));
    await settle();
    expect(requests.map((r) => r.path)).toEqual([
      "/epub-preview.html",
      "/epub-preview-sandbox.js",
      "/assets/reader-AbCd1234.js",
      "/api/assets/tok/Book.epub?v=1",
    ]);
    expect(responded.filter((r) => r.status === 404).map((r) => r.request)).toEqual([
      5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    const page = responded.find((r) => r.request === 1)!.headers;
    expect(page.match(/access-control-allow-origin/gi)).toHaveLength(1);
    expect(page).toContain("Access-Control-Allow-Origin: *");
    expect(page).toContain(`script-src ${origin}${statics}/;`);
    expect(page).toContain(`connect-src ${origin}${statics}/ ${origin}${bookA}/;`);
    expect(responded.find((r) => r.request === 3)!.headers).toContain(
      `connect-src ${origin}${statics}/;`,
    );

    first.close();
    first.close();
    expect(fns.bridgeUnregister.mock.calls).toEqual([[bookA]]);
    emit(
      { ...ask(`${ENV}\nbook 1`, "/api/assets/tok/Book.epub?v=1"), request: 20 },
      { ...ask(`${ENV}\nreader`, `/epub-preview.html?book=${bookA}`), request: 21 },
      { ...ask(`${ENV}\nreader`, "/epub-preview-sandbox.js"), request: 22 },
    );
    await settle();
    expect(responded.slice(-3).map((r) => [r.request, r.status])).toEqual([
      [20, 404],
      [21, 404],
      [22, 200],
    ]);
  });

  it("serves an HTML file's page only its own files, until it closes or the connection ends", async () => {
    const { bridge, emit, responded, fns } = setup();
    // Besides what the page needs, headers that would weaken its own or contact other hosts.
    const { executor, requests } = fakeExecutor("<p>", {
      "content-type": "text/html",
      "content-range": "bytes 0-2/9",
      "access-control-allow-origin": "https://example.com",
      "cache-control": "private, max-age=3600",
      "connection-allowlist": "(*)",
      "content-security-policy": "default-src *; report-uri https://example.com/",
      link: "<https://example.com/>; rel=preconnect",
    });
    const base = bridge.service.baseUrl(ENV);
    const src = `${base}api/assets/tok/dir/a.html?v=1`;
    const lost = vi.fn();
    expect(bridge.openHtmlPage(src, lost)).toBeUndefined();
    bridge.service.attach(ENV, executor, () => {});
    await settle();
    expect(bridge.openHtmlPage("https://example.com/api/assets/tok/a.html", lost)).toBeUndefined();
    expect(bridge.openHtmlPage(`${base}api/other/a.html`, lost)).toBeUndefined();
    const own = `http://127.0.0.1:4100/${"B".repeat(22)}/`;
    const first = bridge.openHtmlPage(src, lost)!;
    expect(first.url).toBe(`${own}dir/a.html?v=1`);
    const ask = (request: number, page: number, path: string) => ({
      kind: "request" as const,
      request,
      secretKind: "render" as const,
      scope: `${ENV}\npage ${page}`,
      path,
    });
    emit(ask(1, 1, "/dir/a.html?v=1"), ask(2, 1, "/../other/x"), ask(3, 1, "/%2e%2e/other/x"));
    await settle();
    expect(requests.map((r) => r.path)).toEqual(["/api/assets/tok/dir/a.html?v=1"]);
    const headers = responded.find((r) => r.request === 1)!.headers;
    expect(responded.filter((r) => r.request !== 1).map((r) => r.status)).toEqual([404, 404]);
    expect(headers.split("\r\n")).toEqual([
      "content-range: bytes 0-2/9",
      "content-type: text/html",
      "Access-Control-Allow-Origin: *",
      "Cache-Control: no-store",
      expect.stringMatching(/^Content-Security-Policy: default-src 'none'; .*for 'script'$/),
      "X-DNS-Prefetch-Control: off",
      "Connection-Allowlist: (response-origin)",
    ]);
    expect(headers).toContain(`connect-src blob: data: ${own};`);
    expect(headers).not.toContain("'self'");

    first.close();
    expect(fns.bridgeUnregister.mock.calls).toEqual([["B".repeat(22)]]);
    expect(lost).not.toHaveBeenCalled();
    bridge.openHtmlPage(src, lost);
    // A new connection takes the old one's place.
    const detach = bridge.service.attach(ENV, executor, () => {});
    expect(lost).toHaveBeenCalledTimes(1);
    bridge.openHtmlPage(src, lost);
    detach();
    expect(lost).toHaveBeenCalledTimes(2);
    emit(ask(4, 1, "/dir/a.html?v=1"), ask(5, 2, "/dir/a.html"), ask(6, 3, "/dir/a.html"));
    await settle();
    expect(responded.slice(-3).map((r) => r.status)).toEqual([404, 404, 404]);
    expect(requests).toHaveLength(1);
  });

  it("keeps reader grants out of the render LRU and re-opens them once forgotten", async () => {
    const { bridge, emit, responded, fns, setForeground, setPort } = setup();
    const base = bridge.service.baseUrl(ENV);
    bridge.service.attach(
      ENV,
      fakeExecutor("x", {}).executor,
      () => {},
      () => {},
    );
    await settle();
    const onLost = vi.fn();
    const reader = bridge.openEpubReader(`${base}api/assets/tok/a.epub`, "a", onLost)!;
    for (let n = 0; n < 300; n += 1) bridge.renderUrl(`${base}api/assets/t${n}/index.html`);
    emit({
      kind: "request",
      request: 1,
      secretKind: "render",
      scope: `${ENV}\nbook 1`,
      path: "/api/assets/tok/a.epub",
    });
    await settle();
    expect(responded.at(-1)).toMatchObject({ request: 1, status: 200 });
    expect(fns.bridgeUnregister).toHaveBeenCalledTimes(300 - 256);

    setForeground(false);
    await settle();
    setPort(4200);
    setForeground(true);
    await settle();
    expect(onLost).toHaveBeenCalledTimes(1);
    reader.close();
    expect(fns.bridgeUnregister).toHaveBeenCalledTimes(300 - 256 + 256 + 3);
  });

  it("listens only in the foreground with a route attached", async () => {
    const { bridge, fns, setForeground } = setup();
    bridge.service.baseUrl(ENV);
    await settle();
    expect(fns.bridgeStop).toHaveBeenCalledTimes(1);
    const onReady = vi.fn();
    const detach = bridge.service.attach(ENV, fakeExecutor("", {}).executor, onReady);
    await settle();
    setForeground(false);
    await settle();
    expect(fns.bridgeStop).toHaveBeenCalledTimes(2);
    setForeground(true);
    await settle();
    expect(onReady.mock.calls.map(([ready]) => ready)).toEqual([true, false, true]);
    detach();
    await settle();
    expect(fns.bridgeStop).toHaveBeenCalledTimes(3);
    expect(fns.bridgeStart).toHaveBeenCalledTimes(3);
  });

  it("forgets every secret and re-dials if the port ever changes", async () => {
    const { bridge, fns, setForeground, setPort } = setup();
    const base = bridge.service.baseUrl(ENV);
    const onReady = vi.fn();
    const onLost = vi.fn();
    bridge.service.attach(ENV, fakeExecutor("", {}).executor, onReady, onLost);
    await settle();
    const render = bridge.renderUrl(`${base}api/assets/tok/index.html`);
    setForeground(false);
    await settle();
    setPort(4200);
    setForeground(true);
    await settle();
    expect(onReady.mock.calls.map(([ready]) => ready)).toEqual([true, false]);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(fns.bridgeUnregister.mock.calls.map(([secret]) => secret).toSorted()).toEqual([
      SECRET,
      "B".repeat(22),
    ]);
    expect(bridge.environmentOf(`${base}api/assets/x`)).toBeUndefined();
    expect(bridge.isBridgeUrl(render)).toBe(false);
    expect(bridge.service.baseUrl(ENV)).toBe(`http://127.0.0.1:4200/${"C".repeat(22)}/`);
  });

  it("ends a request native still holds when answering it fails", async () => {
    const { bridge, emit, ended, fns } = setup();
    bridge.service.baseUrl(ENV);
    bridge.service.attach(ENV, fakeExecutor("x", {}).executor, () => {});
    await settle();
    fns.bridgeRespond.mockImplementationOnce(() => {
      throw new Error("invalid header");
    });
    emit({ kind: "request", request: 7, secretKind: "env", scope: ENV, path: "/api/assets/t/a" });
    await settle();
    expect(ended).toEqual([{ request: 7, error: true }]);
  });

  it("recognizes its port on loopback under any spelling", () => {
    const { bridge } = setup();
    expect(bridge.isBridgeUrl("http://127.0.0.1:4100/x")).toBe(false);
    bridge.service.baseUrl(ENV);
    for (const url of [
      `http://127.0.0.1:4100/${SECRET}/page.html`,
      "HTTP://127.1:4100/anything",
      "http://localhost:4100/",
      "https://0.0.0.0:4100/x",
    ]) {
      expect(bridge.isBridgeUrl(url), url).toBe(true);
    }
    for (const url of ["http://127.0.0.1:4101/x", "https://example.com:4100/x", "about:blank"]) {
      expect(bridge.isBridgeUrl(url), url).toBe(false);
    }
  });
});

it("scrubLoopbackUrls hides bridge secrets", () => {
  expect(scrubLoopbackUrls(`failed http://127.0.0.1:41234/${SECRET}/api/assets/x`)).toBe(
    "failed http://127.0.0.1/<redacted>/api/assets/x",
  );
});
