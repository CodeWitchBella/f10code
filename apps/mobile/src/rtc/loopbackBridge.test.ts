import type { EnvironmentId } from "@t3tools/contracts";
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
  const queue: Array<F10BridgeEvent> = [];
  const responded: Array<{ request: number; status: number; headers: string }> = [];
  const chunks: Array<string> = [];
  const ended: Array<{ request: number; error: boolean }> = [];
  const rtc = {
    bridgeStart: vi.fn((ready: () => void) => {
      onReady = ready;
      return 4100;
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
  return { rtc: rtc as unknown as F10Rtc, fns: rtc, emit, responded, chunks, ended };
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

  it("drops cookies and sandboxes environment documents without scripts", () => {
    const head = loopbackResponseHead({
      status: 200,
      headers: [
        ["content-type", "image/svg+xml"],
        ["set-cookie", "a=b"],
        ["cache-control", "max-age=60"],
      ],
      kind: "env",
      base,
      path: "/api/assets/t/a.svg",
    });
    expect(head).toEqual({
      status: 200,
      headers:
        "content-type: image/svg+xml\r\ncache-control: max-age=60\r\nContent-Security-Policy: sandbox; default-src 'self' data: blob:",
    });
  });

  it("leaves render grants' CSP to the native bridge", () => {
    expect(
      loopbackResponseHead({
        status: 200,
        headers: [["content-type", "text/html"]],
        kind: "render",
        base,
        path: "/index.html",
      }).headers,
    ).toBe("content-type: text/html");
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

  it("gives the EPUB reader a revocable grant serving only its files and one book", async () => {
    const { bridge, emit, responded, fns } = setup();
    const { executor, requests } = fakeExecutor("x", {
      "content-type": "text/html",
      "access-control-allow-origin": "*",
    });
    const base = bridge.service.baseUrl(ENV);
    bridge.service.attach(ENV, executor, () => {});
    await settle();
    expect(bridge.openEpubReader("https://example.com/api/assets/tok/a.epub", "a")).toBeUndefined();
    const reader = bridge.openEpubReader(`${base}api/assets/tok/Book.epub?v=1`, "Book #1.epub")!;
    const grant = `http://127.0.0.1:4100/${"B".repeat(22)}/`;
    expect(reader.url).toBe(
      `${grant}epub-preview.html#file=%2Fapi%2Fassets%2Ftok%2FBook.epub%3Fv%3D1&name=Book+%231.epub`,
    );

    const scope = `${ENV}\nreader 1`;
    expect(fns.bridgeRegister).toHaveBeenLastCalledWith("render", scope);
    const paths = [
      "/epub-preview.html",
      "/epub-preview-sandbox.js",
      "/assets/reader-AbCd1234.js",
      "/api/assets/tok/Book.epub?v=1",
      "/api/assets/tok/Book.epub",
      "/api/assets/tok/other.epub?v=1",
      "/api/projects",
      "/api/auth/session",
      "/assets/../api/projects",
      "/assets/sub/x.js",
      "/index.html",
    ];
    emit(
      ...paths.map((path, index) => ({
        kind: "request" as const,
        request: index + 1,
        secretKind: "render" as const,
        scope,
        path,
      })),
    );
    await settle();
    expect(requests.map((r) => r.path)).toEqual(paths.slice(0, 4));
    expect(responded.filter((r) => r.status === 404).map((r) => r.request)).toEqual([
      5, 6, 7, 8, 9, 10, 11,
    ]);
    const page = responded.find((r) => r.request === 1)!.headers;
    expect(page.match(/access-control-allow-origin/gi)).toHaveLength(1);
    expect(page).toContain("Access-Control-Allow-Origin: *");
    expect(page).toContain(`Content-Security-Policy: default-src 'none'; script-src ${grant};`);

    reader.close();
    reader.close();
    expect(fns.bridgeUnregister).toHaveBeenCalledTimes(1);
    expect(fns.bridgeUnregister).toHaveBeenCalledWith("B".repeat(22));
    emit({ kind: "request", request: 20, secretKind: "render", scope, path: "/epub-preview.html" });
    await settle();
    expect(responded.at(-1)).toMatchObject({ request: 20, status: 404 });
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
});

it("scrubLoopbackUrls hides bridge secrets", () => {
  expect(scrubLoopbackUrls(`failed http://127.0.0.1:41234/${SECRET}/api/assets/x`)).toBe(
    "failed http://127.0.0.1/<redacted>/api/assets/x",
  );
});
