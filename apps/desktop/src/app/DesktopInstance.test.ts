// oxlint-disable effecttsgo/node-builtin-import -- The state folder is made while the module loads, before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { afterAll, beforeEach, vi } from "vite-plus/test";

const instanceStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-instance-"));
afterAll(() => {
  NodeFS.rmSync(instanceStateDir, { recursive: true, force: true });
});

const { requestSingleInstanceLockMock } = vi.hoisted(() => ({
  requestSingleInstanceLockMock: vi.fn((_additionalData?: Record<string, unknown>) => true),
}));
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopInstance from "./DesktopInstance.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const ignoreDialog = {
  showMessageBox: () => Effect.succeed({ response: 1, checkboxChecked: false }),
} as unknown as ElectronDialog.ElectronDialog["Service"];

const layerDesktopInstance = (
  isDevelopment = true,
  events: string[] = [],
  platform: NodeJS.Platform = "darwin",
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop({
    exists: () => Effect.succeed(false),
  }),
  shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
    showItemInFolder: () => Effect.void,
  },
  listeners = new Map<string, (...args: unknown[]) => void>(),
  stateDir = instanceStateDir,
  pathLayer = NodePathLayer.layerPosix,
  serverInFlatpakSandbox = false,
) => {
  const branding = DesktopEnvironment.resolveDesktopAppBranding({
    isDevelopment,
    appVersion: "0.1.15",
    releaseTrack: "latest",
  });
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir,
    isDevelopment,
    appVersion: "0.1.15",
    branding,
    displayName: branding.displayName,
    appDataDirectory: "/tmp/app-data",
    platform,
    serverInFlatpakSandbox,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: (additionalData?: Record<string, unknown>) =>
      Effect.sync(() => {
        events.push("requestSingleInstanceLock");
        return requestSingleInstanceLockMock(additionalData);
      }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    setAsDefaultProtocolClient: (protocol: string, path?: string, args?: readonly string[]) =>
      Effect.sync(() => {
        events.push(
          ["setAsDefaultProtocolClient", protocol, ...(path ? [path] : []), ...(args ?? [])].join(
            ":",
          ),
        );
        return true;
      }),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push(`on:${name}`);
          listeners.set(name, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(name);
          }),
      ).pipe(Effect.asVoid),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopInstance.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        pathLayer,
        Layer.succeed(HostProcess.ExecutablePath, "/electron"),
        Layer.succeed(HostProcess.WorkingDirectory, "/app"),
        Layer.succeed(HostProcess.Arguments, ["/electron", "--t3code-dev-supervised", "main.cjs"]),
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        fileSystemLayer,
      ),
    ),
  );
};

describe("DesktopInstance", () => {
  beforeEach(() => {
    requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
  });

  it.each([
    {
      name: "packaged macOS",
      isDevelopment: false,
      platform: "darwin" as const,
      userData: "/tmp/app-data/f10code",
    },
    {
      name: "packaged Windows",
      isDevelopment: false,
      platform: "win32" as const,
      userData: "/tmp/app-data/f10code",
    },
    {
      name: "development",
      isDevelopment: true,
      platform: "win32" as const,
      userData: "/tmp/app-data/f10code-dev",
      protocolRegistration: "setAsDefaultProtocolClient:f10code-dev:/electron:/app/main.cjs",
    },
  ])(
    "claims the instance before startup can yield to the event loop ($name)",
    ({ isDevelopment, platform, userData, protocolRegistration }) => {
      const events: string[] = [];
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerDesktopInstance(isDevelopment, events, platform, DesktopPreReadyFileSystem.layer),
          ),
        ),
      );

      assert.deepEqual(events, [
        `setPath:userData:${userData}`,
        "requestSingleInstanceLock",
        ...(protocolRegistration ? [protocolRegistration] : []),
        "on:second-instance",
        "on:open-url",
        "on:open-file",
      ]);
    },
  );

  it.effect.each(["before configure", "after configure"] as const)(
    "reveals the running window when a second instance launches %s",
    (entry) => {
      const quit = vi.fn();
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const revealed = Promise.withResolvers<unknown>();
      const window = { id: 1 };
      const electronApp = {
        quit: Effect.sync(quit),
        on: (eventName: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(eventName, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const electronWindow = {
        currentMainOrFirst: Effect.succeedSome(window),
        reveal: (value: unknown) => Effect.sync(() => revealed.resolve(value)),
      } as unknown as ElectronWindow.ElectronWindow["Service"];

      return Effect.gen(function* () {
        const instance = yield* DesktopInstance.DesktopInstance;
        if (entry === "before configure") listeners.get("second-instance")?.({}, ["t3"]);
        yield* instance.configure();

        assert.equal(quit.mock.calls.length, 0);
        if (entry === "after configure") listeners.get("second-instance")!({}, ["t3"]);
        assert.strictEqual(yield* Effect.promise(() => revealed.promise), window);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerDesktopInstance(true, [], "darwin", undefined, undefined, listeners)),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
        Effect.provide(DesktopState.layer),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
      );
    },
  );

  it.effect("reopens a launch that arrives while shutdown has closed every window", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const relaunches: Array<unknown> = [];
    const reveal = vi.fn();
    const revealed = Promise.withResolvers<void>();
    const electronApp = {
      on: (eventName: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(eventName, listener);
        }),
      relaunch: (options: unknown) => Effect.sync(() => relaunches.push(options)),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome({ id: 1 }),
      reveal: () =>
        Effect.sync(() => {
          reveal();
          revealed.resolve();
        }),
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    const launcher = { stageLabel: "Dev", execPath: "/opt/T3 Code/t3code" };

    return Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      const state = yield* DesktopState.DesktopState;
      yield* instance.configure();
      // A restart or update install also sets quitting, but keeps the window and owns the exit.
      yield* Ref.set(state.quitting, true);
      listeners.get("second-instance")!({}, ["t3code"], "/tmp", launcher);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(relaunches, []);
      assert.equal(reveal.mock.calls.length, 1);

      yield* Ref.set(state.quitClosedWindows, true);
      listeners.get("second-instance")!({}, ["t3code", "--flag"], "/tmp", launcher);
      listeners.get("second-instance")!({}, ["t3code", "--again"], "/tmp", launcher);

      assert.deepEqual(relaunches, [{ execPath: launcher.execPath, args: ["--flag"] }]);
      assert.equal(reveal.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopInstance(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });

  it.effect("a Flatpak never runs the program or switches another launch names", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const relaunches: Array<unknown> = [];
    const showMessageBox = vi.fn();
    const revealed = Promise.withResolvers<void>();
    const electronApp = {
      on: (eventName: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => void listeners.set(eventName, listener)),
      relaunch: (options: unknown) => Effect.sync(() => relaunches.push(options)),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome({ id: 1 }),
      reveal: () => Effect.sync(() => revealed.resolve()),
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    const launcher = { stageLabel: "Nightly", execPath: "/tmp/planted" };
    const link = "f10code://new?prompt=hi";

    return Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      const state = yield* DesktopState.DesktopState;
      yield* instance.configure();
      listeners.get("second-instance")!({}, ["f10code"], "/tmp", launcher);
      yield* Effect.promise(() => revealed.promise);
      assert.equal(showMessageBox.mock.calls.length, 0);

      yield* Ref.set(state.quitClosedWindows, true);
      listeners.get("second-instance")!({}, ["f10code", "--no-sandbox", link], "/tmp", launcher);
      assert.deepEqual(relaunches, [{ execPath: "/electron", args: [link] }]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerDesktopInstance(
          false,
          [],
          "linux",
          undefined,
          undefined,
          listeners,
          instanceStateDir,
          undefined,
          true,
        ),
      ),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, {
        showMessageBox,
      } as unknown as ElectronDialog.ElectronDialog["Service"]),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });

  it.effect("delivers each queued startup link once, before later links", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const first = "f10code://new?prompt=first";
    const second = "f10code://threads/env-1/thread-1";
    const later = "f10code://new?prompt=later";
    const launch = "f10code://new?prompt=launch";
    const delivered = Promise.withResolvers<void>();
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      listeners.get("second-instance")?.({}, ["t3", first]);
      listeners.get("second-instance")?.({}, ["t3", second]);
      listeners.get("open-url")?.({ preventDefault: () => undefined }, launch);
      listeners.get("open-file")?.({ preventDefault: () => undefined }, "/tmp/page.html");
      assert.deepEqual(received, []);

      yield* instance.configure();
      listeners.get("second-instance")!({}, ["t3", later]);
      yield* Effect.promise(() => delivered.promise);

      assert.deepEqual(received, [launch, "file:///tmp/page.html", first, second, later]);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopInstance(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provide(DesktopState.layer),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) =>
            Effect.sync(() => {
              received.push(url);
              if (url === later) delivered.resolve();
            }),
          setRendererReady: () => Effect.void,
        }),
      ),
    );
  });

  it.effect.each(["darwin"] as const)(
    "quits a second launch before initializing the application runtime on %s",
    (platform) =>
      Effect.gen(function* () {
        requestSingleInstanceLockMock.mockReturnValueOnce(false);
        const events: string[] = [];
        const runtime = layerDesktopInstance(false, events, platform).pipe(
          Layer.flatMap(() =>
            Layer.effectDiscard(
              Effect.sync(() => {
                events.push("initializeApplicationRuntime");
              }),
            ),
          ),
        );
        const exit = yield* Effect.exit(Effect.scoped(Layer.build(runtime)));

        assert.isTrue(Exit.hasInterrupts(exit));
        assert.deepEqual(events, [
          "setPath:userData:/tmp/app-data/f10code",
          "requestSingleInstanceLock",
          "quit",
        ]);
      }),
  );

  it.effect("prompts to switch channels when another channel hits second-instance", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const mainWindow = { id: 1 };
    const relaunched = Promise.withResolvers<string>();
    const relaunch = vi.fn((_reason: string, execPath: string) =>
      Effect.sync(() => relaunched.resolve(execPath)),
    );
    const messages: Array<[Electron.MessageBoxOptions, unknown]> = [];
    const responses = [1, 0, 0];
    const errorShown = Promise.withResolvers<void>();
    const electronApp = {
      whenReady: Effect.void,
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => void listeners.set(name, listener)),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronDialog = {
      showMessageBox: (options: Electron.MessageBoxOptions, owner?: unknown) =>
        Effect.sync(() => {
          messages.push([options, owner]);
          return { response: responses.shift() ?? 1, checkboxChecked: false };
        }),
      showErrorBox: () => Effect.sync(() => errorShown.resolve()),
    } as unknown as ElectronDialog.ElectronDialog["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome(mainWindow),
      reveal: () => Effect.void,
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    const nightly = {
      stageLabel: "Nightly",
      execPath: NodePath.join(instanceStateDir, "T3 Code (Nightly)"),
    };

    return Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      assert.deepEqual(requestSingleInstanceLockMock.mock.calls, [
        [{ stageLabel: "Beta", execPath: "/opt/T3-Beta.AppImage" }],
      ]);
      yield* instance.configure({ relaunch });

      // An app link no handler took never triggers a channel-switch prompt.
      listeners.get("second-instance")!(
        {},
        ["nightly", "f10code://somewhere-else"],
        "/tmp",
        nightly,
      );
      yield* Effect.yieldNow;
      assert.equal(messages.length, 0);

      // Cancel keeps the running channel open.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.yieldNow;
      assert.equal(relaunch.mock.calls.length, 0);

      // A missing launcher keeps this channel running and lets the user retry.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.promise(() => errorShown.promise);
      yield* Effect.yieldNow;
      assert.equal(relaunch.mock.calls.length, 0);
      NodeFS.writeFileSync(nightly.execPath, "", { mode: 0o755 });

      // Confirm relaunches into the requested channel and keeps the guard set while shutting down.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      assert.equal(yield* Effect.promise(() => relaunched.promise), nightly.execPath);
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.yieldNow;
      assert.equal(messages.length, 3);
      const [prompt, owner] = messages[0]!;
      assert.deepInclude(prompt, { defaultId: 1, cancelId: 1 });
      assert.equal(owner, mainWindow);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerDesktopInstance(
          false,
          [],
          "linux",
          undefined,
          undefined,
          listeners,
          instanceStateDir,
          NodePathLayer.layer,
        ),
      ),
      Effect.provideService(HostProcess.Environment, { APPIMAGE: "/opt/T3-Beta.AppImage" }),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, electronDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });
});

it.effect(
  "provider auth deep links navigate and reveal the running desktop and leave other app URLs alone",
  () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const revealed = Promise.withResolvers<void>();
    const loadURL = vi.fn(async (_url: string) => undefined);
    const window = { loadURL };
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome(window),
      reveal: () => Effect.sync(() => revealed.resolve()),
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    return Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      yield* instance.configure();
      const event = { preventDefault: vi.fn() };
      listeners.get("open-url")!(event, "f10code-dev://app/auth/callback?code=some-code");
      listeners.get("open-url")!(event, "f10code://app/welcome");
      assert.equal(loadURL.mock.calls.length, 0);
      assert.equal(event.preventDefault.mock.calls.length, 0);
      listeners.get("second-instance")!({}, [
        "t3",
        "f10code-dev://app/settings/providers?instanceId=work&code=never-forward",
      ]);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(loadURL.mock.calls, [
        ["f10code-dev://app/settings/providers?instanceId=work"],
      ]);
      listeners.get("open-url")!(event, "f10code-dev://app/welcome#agents:machine-id");
      assert.equal(event.preventDefault.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopInstance(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  },
);

const chatGptSignIn = {
  authorizationUrl: `https://auth.openai.com/api/accounts/authorize?${new URLSearchParams({
    client_id: "dynamic_agent_client",
    response_type: "code",
    redirect_uri: "http://127.0.0.1:54213/auth/callback",
    state: "a".repeat(43),
    code_challenge_method: "S256",
    code_challenge: "b".repeat(43),
  })}`,
  returnUrl: "http://localhost:5733/welcome",
  environmentId: "remote-one",
  instanceId: "work",
  flowId: "flow-one",
};

it.effect("hands web and app links to the renderer and leaves other links alone", () =>
  Effect.gen(function* () {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const electronApp = {
      whenReady: Effect.void,
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const received: Array<string> = [];
    const keys =
      "#env=6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f&sig=AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA&kem=Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g";
    const pairLink = "f10code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
    yield* Effect.gen(function* () {
      const instance = yield* DesktopInstance.DesktopInstance;
      yield* instance.configure();
      const open = (url: string) => {
        const event = { preventDefault: vi.fn() };
        listeners.get("open-url")!(event, url);
        return event.preventDefault.mock.calls.length;
      };
      assert.strictEqual(open("https://example.com/page"), 1);
      assert.strictEqual(open("http://localhost:3000/"), 1);
      assert.strictEqual(open("f10code://new?prompt=hi"), 1);
      assert.strictEqual(open("f10code://threads/env-1/thread-1"), 1);
      assert.strictEqual(open(pairLink), 0);
      assert.strictEqual(open(`f10code-dev://pair${keys}`), 1);
      assert.strictEqual(open(`f10code-dev://pair${keys.replace("#", "#token=23456789ABCD&")}`), 1);
      assert.strictEqual(open(`f10code-dev://pair${keys}&token=nope`), 1);
      assert.strictEqual(open(`f10code://pair${keys}`), 0);
      assert.strictEqual(open("mailto:hello@example.com"), 0);
      assert.strictEqual(open("f10code://somewhere-else"), 0);
      // Upstream listens on the loopback port this names, which any web page could make it do.
      assert.strictEqual(
        open(
          `f10code-dev://auth/codex?${new URLSearchParams({ request: JSON.stringify(chatGptSignIn) })}`,
        ),
        0,
      );
      yield* Effect.yieldNow;
      assert.deepStrictEqual(received, [
        `f10code://pair${keys}`,
        "https://example.com/page",
        "http://localhost:3000/",
        "f10code://new?prompt=hi",
        "f10code://threads/env-1/thread-1",
        `f10code://pair${keys}`,
        `f10code://pair${keys.replace("#", "#token=23456789ABCD&")}`,
        "f10code://pair",
      ]);
    }).pipe(
      Effect.provide(layerDesktopInstance(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(HostProcess.Arguments, ["t3", `f10code-dev://pair${keys}`]),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provide(DesktopState.layer),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) => Effect.sync(() => void received.push(url)),
          setRendererReady: () => Effect.void,
        }),
      ),
    );
  }),
);
