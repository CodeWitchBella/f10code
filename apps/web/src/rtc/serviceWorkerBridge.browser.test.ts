import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopRenderFrameReply } from "@t3tools/contracts/ipc";
import { RtcHttpBridge, type RtcHttpExecutor } from "@t3tools/client-runtime/rtc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DESKTOP_RENDER_FRAME_MESSAGE } from "@t3tools/shared/devProxy";
import { vi } from "vite-plus/test";

import { renderFrameUrl } from "./desktopRenderFrames";
import { layer, NAVIGABLE_PATH } from "./serviceWorkerBridge";

const environmentId = EnvironmentId.make("sw-test-env");

const executor: RtcHttpExecutor = {
  closed: () => false,
  socket: () => {
    throw new Error("not used");
  },
  // Not a Response: its constructor would drop the Set-Cookie before the worker could.
  request: async () =>
    ({
      status: 200,
      headers: [
        ["content-type", "text/html"],
        ["set-cookie", "f10swtest=1; Path=/"],
      ],
      body: new Response("<!doctype html><p>env document</p>").body,
    }) as unknown as Response,
};

/** The browser's own load, so it goes through the Service Worker. */
const browserLoad = (url: string) => fetch(url).then((response) => response.text());

it.effect("opens an environment's document sandboxed, without its cookies", () =>
  Effect.gen(function* () {
    const bridge = yield* RtcHttpBridge;
    const ready = Promise.withResolvers<boolean>();
    yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(environmentId, executor, ready.resolve)),
      (detach) => Effect.sync(detach),
    );
    expect(yield* Effect.promise(() => ready.promise)).toBe(true);
    const url = `${bridge.baseUrl(environmentId)}api/assets/tok.sig/page.html`;
    const text = yield* Effect.promise(() => browserLoad(url));
    expect(text).toContain("env document");

    const frame = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
      (created) => Effect.sync(() => created.remove()),
    );
    yield* Effect.promise(
      () =>
        new Promise((resolve) => {
          frame.addEventListener("load", resolve, { once: true });
          frame.src = url;
        }),
    );
    // A forced `sandbox` gives the document an opaque origin, so the app can't reach into it.
    expect(frame.contentDocument).toBeNull();
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(document.cookie).not.toContain("f10swtest")),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("serves desktop render frames only from their grant, GET and HEAD only", () =>
  Effect.gen(function* () {
    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    const renderExecutor: RtcHttpExecutor = {
      closed: () => false,
      socket: executor.socket,
      request: async ({ method, path }) => {
        requests.push({ method, path });
        return new Response("body{}", { headers: { "content-type": "text/css" } });
      },
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        window.desktopBridge = { supportsRenderFrames: () => true } as DesktopBridge;
      }),
      () => Effect.sync(() => delete window.desktopBridge),
    );
    const bridge = yield* RtcHttpBridge;
    yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(environmentId, renderExecutor, () => undefined)),
      (detach) => Effect.sync(detach),
    );
    const src = renderFrameUrl(`${bridge.baseUrl(environmentId)}api/assets/tok.sig/doc.html?x=1`);
    const grantId = /^f10render:\/\/([0-9a-f]{32})\/doc\.html\?x=1$/.exec(src)?.[1];
    expect(grantId).toBeDefined();

    // What the preload does with each request main forwards.
    const load = (method: string, path: string, id = grantId) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve) => {
        const { port1, port2 } = new MessageChannel();
        let status = 0;
        let body = "";
        port1.onmessage = (event: MessageEvent<DesktopRenderFrameReply>) => {
          const reply = event.data;
          if (reply.type === "head") {
            status = reply.status;
            port1.postMessage({ type: "pull" });
          } else if (reply.type === "chunk") {
            body += new TextDecoder().decode(reply.chunk);
            port1.postMessage({ type: "pull" });
          } else resolve({ status, body });
        };
        window.postMessage(
          { [DESKTOP_RENDER_FRAME_MESSAGE]: { grantId: id, method, path, headers: [] } },
          window.location.origin,
          [port2],
        );
      });

    expect(yield* Effect.promise(() => load("GET", "/css/site.css?v=2"))).toEqual({
      status: 200,
      body: "body{}",
    });
    for (const [method, path, id, status] of [
      ["POST", "/doc.html", grantId, 405],
      ["GET", "/doc.html", "0".repeat(32), 404],
      ["GET", "/..%2f..%2fprojects", grantId, 404],
      ["GET", "/%2e%2e/%2e%2e/projects", grantId, 404],
      ["GET", "//evil/doc.html", grantId, 404],
      ["GET", "/a\\..\\b", grantId, 404],
    ] as const) {
      expect((yield* Effect.promise(() => load(method, path, id))).status, path).toBe(status);
    }
    // Without the mark the server leaves out the page guard.
    expect(requests).toEqual([
      { method: "GET", path: "/api/assets/tok.sig.framed/css/site.css?v=2" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses navigations the app never makes and still lets it frame assets", () =>
  Effect.gen(function* () {
    const methods: Array<string> = [];
    const documentExecutor: RtcHttpExecutor = {
      closed: () => false,
      socket: executor.socket,
      request: async ({ method }) => {
        methods.push(method);
        return new Response("<!doctype html><iframe></iframe>", {
          headers: { "content-type": "text/html" },
        });
      },
    };
    const bridge = yield* RtcHttpBridge;
    const ready = Promise.withResolvers<boolean>();
    yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(environmentId, documentExecutor, ready.resolve)),
      (detach) => Effect.sync(detach),
    );
    expect(yield* Effect.promise(() => ready.promise)).toBe(true);
    const base = bridge.baseUrl(environmentId);
    const element = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
      Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement(tag))),
        (created) => Effect.sync(() => created.remove()),
      );
    const loaded = (frame: HTMLIFrameElement, start: () => void) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            // A srcdoc that submits a form loads twice; a sandboxed document's location throws.
            frame.addEventListener("load", () => {
              try {
                if (frame.contentWindow?.location.href === "about:srcdoc") return;
              } catch {}
              resolve();
            });
            start();
          }),
      );

    // What a cross-site page's auto-submitted form does; the worker can't tell it from the app's.
    const target = yield* element("iframe");
    yield* loaded(target, () => {
      target.srcdoc = `<form method="post" action="${base}api/auth/clients/revoke-others"></form><script>document.forms[0].submit()</script>`;
    });
    expect(target.contentDocument?.body.textContent).toBe("Method Not Allowed");
    expect(methods).toEqual([]);

    // A GET the app only fetches is never a navigation, even from the app's own page.
    const json = yield* element("iframe");
    yield* loaded(json, () => (json.src = `${base}api/orchestration/snapshot`));
    expect(json.contentDocument?.body.textContent).toBe("Forbidden");
    expect(methods).toEqual([]);

    // A guest link's thread is someone else's: its page gets nothing with this device's rights.
    const guest = yield* element("iframe");
    yield* loaded(guest, () => (guest.src = "/guest"));
    const refused = yield* Effect.promise(() =>
      (guest.contentWindow as Window & typeof globalThis).fetch(`${base}api/assets/tok.sig/a.png`),
    );
    expect(refused.status).toBe(403);
    expect(methods).toEqual([]);

    // `frame-ancestors 'self'` still lets the app frame it (a rendered one shows its child frame).
    const own = yield* element("iframe");
    yield* loaded(own, () => (own.src = `${base}api/assets/tok.sig/doc.html`));
    expect(own.contentWindow?.length).toBe(1);
    expect(methods).toEqual(["GET"]);

    // The worker can't import the window's rule, so it carries the same one.
    const worker = yield* Effect.promise(() => browserLoad("/f10-sw.js"));
    expect(worker).toContain(`const NAVIGABLE_PATH = ${NAVIGABLE_PATH};`);
    expect(NAVIGABLE_PATH.test("/api/preview-stream/download")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
