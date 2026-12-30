// oxlint-disable effecttsgo/node-builtin-import -- Act as the Vite plugin with a real ML-DSA key.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_HEARTBEAT_MS,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendProof,
} from "@t3tools/shared/devProxy";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

const { registerSchemesMock } = vi.hoisted(() => ({ registerSchemesMock: vi.fn() }));

vi.mock("electron", () => ({
  MessageChannelMain: class {
    readonly port1 = { on: vi.fn(), start: () => {}, postMessage: () => {}, close: () => {} };
    readonly port2 = {
      postMessage: (data: unknown) => {
        for (const [name, listener] of this.port1.on.mock.calls) {
          if (name === "message") listener({ data });
        }
      },
    };
  },
  net: { fetch: netFetchMock },
  protocol: {
    handle: handleMock,
    unhandle: unhandleMock,
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";
import { forwardRenderFrameRequest } from "./ElectronRenderProtocol.ts";
import * as DesktopCustomFrontend from "../app/DesktopCustomFrontend.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as ElectronDialog from "./ElectronDialog.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

const frontendLayer = (settings = DesktopAppSettings.layerTest()) =>
  DesktopCustomFrontend.layer.pipe(
    Layer.provideMerge(settings),
    Layer.provideMerge(
      Layer.mock(DesktopWindow.DesktopWindow, { runMainContentsCommand: () => Effect.void }),
    ),
    Layer.provideMerge(
      Layer.mock(ElectronDialog.ElectronDialog, {
        showMessageBox: () => Effect.succeed({ response: 0, checkboxChecked: false }),
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.merge(layerProtocol),
  );

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("registers no scheme with corsEnabled", () =>
    Effect.gen(function* () {
      yield* Layer.build(ElectronProtocol.layerSchemePrivileges);
      const schemes = registerSchemesMock.mock.calls.flatMap(([entries]) => entries);
      assert.isAbove(schemes.length, 0);
      // Electron 44 skips CORS on corsEnabled protocol.handle schemes: any page could read them.
      for (const { scheme, privileges } of schemes) {
        assert.notOk(privileges.corsEnabled, scheme);
      }
      assert.deepEqual(
        schemes
          .filter((entry) => entry.privileges.allowServiceWorkers)
          .map((entry) => entry.scheme),
        ["f10code", "f10code-dev"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("render frames take GET and HEAD only, and need the app window", () =>
    Effect.gen(function* () {
      const postMessage = vi.fn();
      const window = { isDestroyed: () => false, postMessage } as unknown as Electron.WebContents;
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
        const request = new Request("f10render://0123/doc.html", { method });
        const response = yield* Effect.promise(() => forwardRenderFrameRequest(request, window));
        assert.equal(response.status, 405, method);
      }
      assert.equal(postMessage.mock.calls.length, 0);
      const orphan = yield* Effect.promise(() =>
        forwardRenderFrameRequest(new Request("f10render://0123/doc.html"), undefined),
      );
      assert.equal(orphan.status, 503);
    }),
  );

  it.effect("opens a render frame only to the hosts of a page the window calls a VM thread's", () =>
    Effect.gen(function* () {
      const offline = "(response-origin)";
      const hosts = '(response-origin "https://api.example.com/*" "https://{:sub.}+example.org/*")';
      for (const [vmPage, sent, allowlist] of [
        [true, hosts, hosts],
        [undefined, hosts, offline],
        [false, hosts, offline],
        ["yes", hosts, offline],
        [true, offline, offline],
        [true, null, offline],
        [true, "(response-origin *)", offline],
        [true, '(response-origin "https://*/*")', offline],
        [true, '(response-origin "http://api.example.com/*")', offline],
        [true, '(response-origin "https://127.0.0.1/*")', offline],
        [true, '(response-origin "https://router.local/*")', offline],
        [true, `${hosts.slice(0, -1)});redirects=allow`, offline],
        [true, `${offline}, ${hosts}`, offline],
      ] as const) {
        const window = {
          isDestroyed: () => false,
          postMessage: (_channel: string, _message: unknown, [port]: [Electron.MessagePortMain]) =>
            port.postMessage({
              type: "head",
              status: 200,
              headers: [
                ["content-type", "text/html"],
                ["content-security-policy", "default-src *"],
                ...(sent === null ? [] : [["connection-allowlist", sent]]),
              ],
              vmPage,
            }),
        } as unknown as Electron.WebContents;
        const { headers } = yield* Effect.promise(() =>
          forwardRenderFrameRequest(new Request("f10render://0123/page.html"), window),
        );
        const label = `${vmPage} ${sent}`;
        assert.equal(headers.get("connection-allowlist"), allowlist, label);
        // Its own policy, whatever the server's says: an allowed host's page may not be framed.
        assert.equal(
          headers.get("content-security-policy")!.includes("frame-src blob: data:;"),
          allowlist === hosts,
          label,
        );
      }
    }),
  );

  it.effect("serves the bundled client from disk without a backend", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      yield* fileSystem.writeFileString(`${directory}/app.js`, "export default 1;");
      yield* fileSystem.writeFileString(`${directory}/f10-sw.js`, "self.x = 1;");
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "t3code",
        custom: () => undefined,
        assetDirectory: directory,
      });
      const request = (pathname: string, init?: RequestInit) =>
        Effect.promise(() => handler!(new Request(`t3code://app${pathname}`, init)));

      const page = yield* request("/settings/connections");
      assert.equal(yield* Effect.promise(() => page.text()), "<html>app</html>");
      assert.include(page.headers.get("content-security-policy") ?? "", "default-src 'self'");
      const dottedRoute = yield* request("/environment/thread.with.dots", {
        headers: { accept: "text/html" },
      });
      assert.equal(yield* Effect.promise(() => dottedRoute.text()), "<html>app</html>");

      const script = yield* request("/app.js?v=1");
      assert.equal(yield* Effect.promise(() => script.text()), "export default 1;");
      assert.include(script.headers.get("content-type") ?? "", "javascript");

      const worker = yield* request("/f10-sw.js");
      assert.equal(worker.headers.get("cache-control"), "no-cache");
      // The Service Worker's prefix never falls back to index.html.
      for (const path of ["/__f10/env/e1/api/assets/x", "/__f10"]) {
        assert.equal((yield* request(path, { headers: { accept: "text/html" } })).status, 404);
      }
      assert.equal((yield* request("/missing.js")).status, 404);
      assert.equal((yield* request("/%2e%2e%2fsecret.txt")).status, 404);
      assert.equal((yield* request("/%invalid")).status, 400);
      assert.equal((yield* request("/", { method: "POST" })).status, 405);
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("recovers during a missing build even if clearing the saved preference fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const custom = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(`${directory}/index.html`, "bundled");
      yield* fs.writeFileString(`${custom}/index.html`, "custom");
      const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
        get: Effect.succeed({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          customFrontend: { directory: custom },
        }),
        setCustomFrontend: () =>
          Effect.fail(
            new DesktopAppSettings.DesktopSettingsWriteError({
              operation: "replace-settings-file",
              path: directory,
              cause: new Error("read-only"),
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        yield* frontend.start;
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, next) => {
          handler = next;
        });
        yield* (yield* ElectronProtocol.ElectronProtocol).registerDesktopProtocol({
          scheme: "t3code",
          assetDirectory: directory,
          custom: frontend.current,
        });
        const document = () =>
          Effect.promise(() =>
            handler!(
              new Request("t3code://app/", {
                headers: { accept: "text/html" },
              }),
            ).then((response) => response.text()),
          );
        assert.equal(yield* document(), "custom");
        assert.isString(yield* frontend.choose({ directory }, () => Effect.succeed(true)));
        assert.equal(yield* document(), "custom");
        yield* fs.remove(`${custom}/index.html`);
        assert.include(yield* document(), "Use bundled frontend");
        const missing = yield* Effect.promise(() =>
          handler!(new Request("t3code://app/missing.js")),
        );
        assert.equal(missing.status, 404);
        yield* frontend.restore;
        assert.equal(yield* document(), "bundled");
      }).pipe(Effect.provide(frontendLayer(settings)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "restores only a trusted server, verifies its assets and reconnects to the same checkout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${directory}/index.html`, "bundled");
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, nextHandler) => {
          handler = nextHandler;
        });
        const protocol = yield* ElectronProtocol.ElectronProtocol;
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* protocol.registerDesktopProtocol({
          scheme: "t3code",
          custom: frontend.current,
          assetDirectory: directory,
        });
        const request = (path: string) =>
          Effect.promise(() => handler!(new Request(`t3code://app${path}`)));
        let changed = yield* Deferred.make<void>();
        yield* frontend.onChange(() => Deferred.doneUnsafe(changed, Effect.void));
        const select = (server: string) => frontend.choose({ server }, () => Effect.succeed(true));
        for (const origin of [
          "http://127.0.0.1:5733@example.com:5733/",
          "https://example.com:5733/",
          "http://localhost:65536",
          "http://0.0.0.0:5733",
          "http://192.168.1.2:5733/api",
          "http://dev.example.ts.net/?query",
          "file:///tmp/frontend",
        ]) {
          assert.isString(yield* select(origin));
        }
        assert.equal(netFetchMock.mock.calls.length, 0);

        const signals: AbortSignal[] = [];
        const openRequests = () => signals.filter((signal) => !signal.aborted);
        let stream = new TransformStream<Uint8Array, Uint8Array>();
        const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ml-dsa-44");
        const pin = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
        let instance = "vite";
        netFetchMock.mockImplementation((url: string, init: RequestInit) => {
          const challenge = new Headers(init.headers).get(DESKTOP_FRONTEND_HEADER)!;
          const headers = new Headers({
            [DESKTOP_FRONTEND_HEADER]: instance,
            [DESKTOP_FRONTEND_KEY]: pin,
          });
          const path = new URL(url).pathname;
          const watch = path === DESKTOP_FRONTEND_WATCH_PATH;
          signals.push(init.signal!);
          const body = 'new URL(import.meta.url); const directSocketHost = "127.0.0.1:5733/";';
          const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
          const proof = watch
            ? frontendProof(challenge, instance)
            : frontendProof(challenge, instance, path, 200, "text/plain;charset=UTF-8", digest);
          headers.set(
            DESKTOP_FRONTEND_PROOF,
            NodeCrypto.sign(null, proof, privateKey).toString("base64url"),
          );
          if (watch) {
            const valid = url.startsWith("https://dev.example.ts.net/");
            return Promise.resolve(new Response(valid ? stream.readable : "other", { headers }));
          }
          return Promise.resolve(new Response(path === "/app.js" ? "tampered" : body, { headers }));
        });
        for (const server of [
          "http://192.168.1.2:5733",
          "http://100.100.2.3:5733",
          "http://localhost:5733",
        ]) {
          yield* settings.setCustomFrontend({ server, publicKey: "different key" });
          yield* frontend.start;
          assert.isUndefined(frontend.current());
        }
        assert.equal(netFetchMock.mock.calls.length, 3);
        assert.lengthOf(openRequests(), 0);

        const server = "https://dev.example.ts.net";
        yield* settings.setCustomFrontend({ server, publicKey: pin });
        yield* frontend.start;
        assert.isDefined(frontend.current());
        yield* frontend.choose({ server: "http://192.168.1.2:5733" }, () => Effect.succeed(false));
        assert.deepEqual((yield* settings.get).customFrontend, { server, publicKey: pin });
        assert.lengthOf(openRequests(), 1);
        for (const path of ["/@vite/client", "/bundledDevClient.mjs"]) {
          const client = yield* request(path);
          const code = yield* Effect.promise(() => client.text());
          assert.include(code, server + path);
          assert.notInclude(code, "127.0.0.1");
        }
        // Only the new watch stays open: Chromium allows six connections per host.
        stream = new TransformStream<Uint8Array, Uint8Array>();
        yield* TestClock.adjust(DESKTOP_FRONTEND_HEARTBEAT_MS * 3);
        yield* Deferred.await(changed);
        assert.deepEqual(openRequests(), signals.slice(-1));
        assert.equal((yield* request("/api/health")).status, 404);
        assert.equal((yield* request("/app.js")).status, 503);
        assert.equal(netFetchMock.mock.calls.at(-1)?.[1].redirect, "error");

        // A Vite restart: the same checkout key answers with a new instance.
        const closed = stream.writable;
        stream = new TransformStream<Uint8Array, Uint8Array>();
        instance = "vite-2";
        changed = yield* Deferred.make<void>();
        yield* Effect.promise(() => closed.close());
        yield* Deferred.await(changed);
        assert.deepEqual((yield* settings.get).customFrontend, { server, publicKey: pin });
        const client = yield* request("/@vite/client");
        assert.include(yield* Effect.promise(() => client.text()), server + "/@vite/client");
        yield* frontend.restore;
        assert.lengthOf(openRequests(), 0);
      }).pipe(Effect.provide(frontendLayer())),
  );

  it.effect("proxies the stable renderer origin to the current app server", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(new Response("ok"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code-dev",
            custom: () => undefined,
            targetOrigin: new URL("http://127.0.0.1:3773/"),
          });
          assert.isDefined(handler);

          const response = yield* Effect.promise(() =>
            handler!(
              new Request("t3code-dev://app/src/main.tsx?v=1", {
                headers: {
                  accept: "text/javascript",
                  cookie: "session=1",
                  origin: "t3code-dev://app",
                  referer: "t3code-dev://app/",
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          );
          assert.equal(yield* Effect.promise(() => response.text()), "ok");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "connect-src 'self' blob: http: https: ws: wss:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "img-src 'self' t3code-dev: blob: data: http: https:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "font-src 'self' t3code-dev: data:",
          );
          for (const [path, method] of [
            ["/api/health", "GET"],
            ["/oauth/token", "GET"],
            ["/.well-known/x", "GET"],
            ["/ws", "GET"],
            ["/mcp", "GET"],
            ["/src/main.tsx", "POST"],
          ] as const) {
            const refused = yield* Effect.promise(() =>
              handler!(new Request(`t3code-dev://app${path}`, { method })),
            );
            assert.equal(refused.status, 404, `${method} ${path}`);
          }
        }),
      );

      assert.deepEqual(
        handleMock.mock.calls.map((call) => call[0]),
        ["t3code-dev"],
      );
      assert.equal(netFetchMock.mock.calls.length, 1);
      assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/src/main.tsx?v=1");
      assert.equal(netFetchMock.mock.calls[0]?.[1]?.credentials, "omit");
      const forwardedHeaders = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.equal(forwardedHeaders.get("accept"), "text/javascript");
      assert.isNull(forwardedHeaders.get("cookie"));
      assert.isNull(forwardedHeaders.get("origin"));
      assert.isNull(forwardedHeaders.get("referer"));
      assert.isNull(forwardedHeaders.get("sec-fetch-site"));
      assert.deepEqual(unhandleMock.mock.calls, [["t3code-dev"]]);
    }).pipe(Effect.provide(layerProtocol)),
  );
});
