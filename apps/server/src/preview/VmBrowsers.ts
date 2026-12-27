/**
 * The browsers that draw the servers of VMs, one per VM and none shared with the user's own tabs. Its
 * pages are the guest's, so each runs in Chrome's sandbox under a memory limit, keeps nothing on
 * disk, and has no network but `VmNetworkProxy.servePreview`.
 */
import type { ThreadId, VmId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import type { VmPreviewProxy } from "@t3tools/vm-firecracker/preview-proxy";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { BrowserContext, ConnectOverCDPTransport } from "playwright-core";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import { NO_NETWORK_ARGS } from "../htmlRender/headlessChrome.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { vmIdOf } from "../vm/VmMembers.ts";
import * as VmNetworkProxy from "../vm/VmNetworkProxy.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { connectBrowser } from "./ServerBrowserContexts.ts";

const MEMORY_BYTES = 2 * 1024 ** 3;
const MAX_BROWSERS = 8;
const MAX_TABS_PER_VM = 8;
/** How long a hidden page still reaches its VM, so a look at another panel doesn't reload it. */
const HIDDEN_GRACE = "30 seconds";
const LAUNCH_TIMEOUT = "30 seconds";

export class VmBrowserError extends Schema.TaggedError<VmBrowserError>()("VmBrowserError", {
  reason: Schema.Literals(["limit", "tabs", "browsers", "root", "launch"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "limit":
        return "This server can't limit the memory of a VM's browser, which needs a systemd user manager, so it doesn't open a VM's servers.";
      case "tabs":
        return `This VM already has ${MAX_TABS_PER_VM} browser tabs. Close one first.`;
      case "browsers":
        return `${MAX_BROWSERS} VMs already have open browser tabs. Close those of another VM first.`;
      case "root":
        return "This server runs as root, where Chrome's sandbox cannot start, and a VM's servers are never opened without it. Run the server as a nonroot user.";
      case "launch":
        return "The browser for this VM's servers could not start.";
    }
  }
}

export interface VmBrowserTab {
  readonly context: BrowserContext;
  /** Whether someone looks at it now. A new tab counts as just hidden. */
  readonly setVisible: (visible: boolean) => Effect.Effect<void>;
  /** Its page is gone. The browser and all it kept go with the VM's last tab. */
  readonly release: Effect.Effect<void>;
}

export class VmBrowsers extends Context.Service<
  VmBrowsers,
  {
    /**
     * A place for a tab in the browser of the thread's VM, which starts with the first. Once nobody
     * has looked at any of the VM's tabs for a while they lose the VM, so none keeps it from
     * sleeping, until someone looks again.
     */
    readonly openTab: (
      threadId: ThreadId,
    ) => Effect.Effect<
      VmBrowserTab,
      | VmBrowserError
      | PreviewBrowser.PreviewBrowserInstallError
      | PreviewBrowser.PreviewBrowserInstallingError
      | PreviewBrowser.PreviewBrowserUnsupportedError
      | PreviewBrowserHost.PreviewBrowserHostError
    >;
  }
>()("t3/preview/VmBrowsers") {}

// What a page writes into an event is read before anything is parsed, and Chrome waits while the
// server is behind, so no page takes more than its share of the server's one thread.
const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_FRAME_CHARS = 16 * 1024 * 1024;
const MESSAGES_PER_SECOND = 4_000;
const CHARS_PER_SECOND = 48 * 1024 * 1024;
const BURST_SECONDS = 4;
const DROPPED_EVENT = /^\{"method":"(?:Runtime\.(?:consoleAPICalled|exceptionThrown)|Log\.)/u;
const FRAME_OR_REPLY = /^\{(?:"id":|"method":"Page\.screencastFrame")/u;
const REPLY_ID = /^\{"id":(\d+)[,}]/u;

/** Splits Chrome's NUL-delimited messages, keeping only the start of one that is too long. */
export const makeMessageReader = () => {
  let parts: Array<string> = [];
  let chars = 0;
  let start = "";
  let dropped = false;
  const append = (text: string) => {
    if (start.length < 64) start = (start + text).slice(0, 64);
    chars += text.length;
    if (dropped) return;
    if (
      DROPPED_EVENT.test(start) ||
      chars > (FRAME_OR_REPLY.test(start) ? MAX_FRAME_CHARS : MAX_EVENT_CHARS)
    ) {
      dropped = true;
      parts = [];
      return;
    }
    parts.push(text);
  };
  return (text: string) => {
    const messages: Array<{ readonly start: string; readonly raw: string | undefined }> = [];
    let from = 0;
    for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", from)) {
      append(text.slice(from, end));
      messages.push({ start, raw: dropped ? undefined : parts.join("") });
      parts = [];
      chars = 0;
      start = "";
      dropped = false;
      from = end + 1;
    }
    if (from < text.length) append(text.slice(from));
    return messages;
  };
};

const encoder = new TextEncoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const makeTransport = (outgoing: Queue.Enqueue<Uint8Array>) => {
  const sessions = new Map<number, string | undefined>();
  const transport: ConnectOverCDPTransport = {
    send: (message) => {
      const { id, sessionId } = message as { readonly id?: number; readonly sessionId?: string };
      if (id !== undefined) sessions.set(id, sessionId);
      Queue.offerUnsafe(outgoing, encoder.encode(`${encodeJson(message)}\0`));
    },
    // The browser goes with its scope.
    close: () => {},
  };
  const deliver = (start: string, raw: string | undefined) => {
    const id = REPLY_ID.exec(start)?.[1];
    const sessionId = id === undefined ? undefined : sessions.get(Number(id));
    if (id !== undefined) sessions.delete(Number(id));
    if (raw !== undefined) {
      const message = decodeJson(raw);
      if (message._tag === "Some") transport.onmessage?.(message.value);
    } else if (id !== undefined) {
      transport.onmessage?.({
        id: Number(id),
        ...(sessionId === undefined ? {} : { sessionId }),
        error: { code: -32000, message: "The page returned too much." },
      });
    }
  };
  return { transport, deliver };
};

/** Waits once a page's messages outrun what the server gives them. */
const makeBudget = Effect.gen(function* () {
  let messages = MESSAGES_PER_SECOND * BURST_SECONDS;
  let chars = CHARS_PER_SECOND * BURST_SECONDS;
  let filledAt = yield* Clock.currentTimeMillis;
  return Effect.fnUntraced(function* (length: number) {
    const now = yield* Clock.currentTimeMillis;
    const seconds = Math.max(0, now - filledAt) / 1000;
    filledAt = now;
    messages =
      Math.min(MESSAGES_PER_SECOND * BURST_SECONDS, messages + seconds * MESSAGES_PER_SECOND) - 1;
    chars = Math.min(CHARS_PER_SECOND * BURST_SECONDS, chars + seconds * CHARS_PER_SECOND) - length;
    const behind = Math.max(-messages / MESSAGES_PER_SECOND, -chars / CHARS_PER_SECOND);
    if (behind > 0) yield* Effect.sleep(Math.ceil(behind * 1000) + 20);
  });
});

const browserArgs = (proxyPort: number, profile: string) => [
  "--headless",
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-gpu",
  "--force-device-scale-factor=2",
  "--hide-scrollbars",
  "--mute-audio",
  // A page would open windows without end. `Page.windowOpen` still tells which link a user clicked.
  "--block-new-web-contents",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  `--proxy-server=socks5://127.0.0.1:${proxyPort}`,
  ...NO_NETWORK_ARGS.slice(2),
  // Chrome's own requests would otherwise reach the proxy too.
  "--disable-background-networking",
  "--disable-component-update",
  `--user-data-dir=${profile}`,
];

/**
 * Nothing of the server's own environment. With the session bus's address Chrome would ask systemd
 * for a scope of its own, which has no memory limit.
 */
const browserEnvironment = (home: string) => [
  "-i",
  `HOME=${home}`,
  `TMPDIR=${home}`,
  ...["PATH", "LANG", "LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH"].flatMap((name) =>
    process.env[name] ? [`${name}=${process.env[name]}`] : [],
  ),
];

const make = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const network = yield* VmNetworkProxy.VmNetworkProxy;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const layerScope = yield* Effect.scope;
  const { command: setupCommand } = yield* resolveHostCliCommand(
    PreviewBrowserHost.SETUP_SUBCOMMAND,
    ["--base-dir", config.baseDir],
  );

  interface RunningBrowser {
    readonly context: BrowserContext;
    readonly proxy: VmPreviewProxy;
  }

  const launch = Effect.fn("VmBrowsers.launch")(function* (vmId: VmId, executable: string) {
    const failed = (cause: unknown) => new VmBrowserError({ reason: "launch", cause });
    const proxy = yield* network
      .servePreview(vmId)
      .pipe(Effect.provideService(VmRuntime, runtime), Effect.mapError(failed));
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-vm-browser-" })
      .pipe(Effect.mapError(failed));
    const { command, args, unit } = yield* agentScope.wrap({
      command: "/usr/bin/env",
      args: [
        ...browserEnvironment(directory),
        executable,
        ...browserArgs(proxy.port, path.join(directory, "profile")),
      ],
      name: "vm-browser",
      memoryMaxBytes: MEMORY_BYTES,
    });
    if (unit === undefined) return yield* new VmBrowserError({ reason: "limit" });
    // Runs after the browser's own release, for whatever that left.
    yield* Effect.addFinalizer(() => agentScope.stop(unit));
    const outgoing = yield* Queue.unbounded<Uint8Array>();
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command, args, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
          additionalFds: {
            fd3: { type: "input", stream: Stream.fromQueue(outgoing) },
            fd4: { type: "output" },
          },
        }),
      )
      .pipe(Effect.mapError(failed));
    let stderrTail = "";
    const stderr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderrTail = (stderrTail + text).slice(-2_048);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    const { transport, deliver } = makeTransport(outgoing);
    const read = makeMessageReader();
    const spend = yield* makeBudget;
    const ended = yield* Deferred.make<void>();
    yield* child.getOutputFd(4).pipe(
      Stream.decodeText(),
      Stream.runForEach(
        Effect.fnUntraced(function* (text) {
          for (const { start, raw } of read(text)) {
            yield* spend(0);
            // Playwright expects each message in a task of its own.
            yield* Effect.callback<void>((resume) => {
              setImmediate(() => {
                deliver(start, raw);
                resume(Effect.void);
              });
            });
          }
          yield* spend(text.length);
        }),
      ),
      Effect.ignore,
      Effect.ensuring(
        Effect.suspend(() => {
          transport.onclose?.();
          return Deferred.succeed(ended, undefined);
        }),
      ),
      Effect.forkScoped,
    );
    const context = yield* Effect.tryPromise({
      try: () => connectBrowser(transport),
      catch: failed,
    }).pipe(
      Effect.raceFirst(Deferred.await(ended).pipe(Effect.andThen(Effect.fail(failed(undefined))))),
      Effect.timeoutOrElse({
        duration: LAUNCH_TIMEOUT,
        orElse: () => Effect.fail(failed("timeout")),
      }),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Fiber.await(stderr).pipe(Effect.timeoutOption("1 second"));
          const hostError = yield* PreviewBrowserHost.diagnoseLaunchFailure({
            executable,
            setupCommand,
            output: stderrTail,
          });
          yield* Effect.logWarning("A VM's browser could not start", { cause: error, stderrTail });
          return yield* hostError?._tag === "PreviewBrowserRootError"
            ? new VmBrowserError({ reason: "root" })
            : (hostError ?? error);
        }),
      ),
    );
    return { context, proxy };
  });

  interface VmBrowser extends RunningBrowser {
    readonly scope: Scope.Closeable;
    readonly tabs: Set<{ visible: boolean }>;
    readonly hiding: FiberHandle.FiberHandle;
  }
  const browsers = new Map<VmId, VmBrowser>();
  const lock = yield* Semaphore.make(1);

  /** Awake while a tab is visible, and for a while after. */
  const settle = Effect.fnUntraced(function* (browser: VmBrowser) {
    if ([...browser.tabs].some((tab) => tab.visible)) {
      yield* FiberHandle.clear(browser.hiding);
      return yield* browser.proxy.setAwake(true);
    }
    yield* FiberHandle.run(
      browser.hiding,
      Effect.sleep(HIDDEN_GRACE).pipe(Effect.andThen(browser.proxy.setAwake(false))),
      { onlyIfMissing: true },
    );
  });

  const close = Effect.fnUntraced(function* (vmId: VmId, browser: VmBrowser) {
    if (browsers.get(vmId) === browser) browsers.delete(vmId);
    yield* Scope.close(browser.scope, Exit.void);
  });

  const start = Effect.fnUntraced(function* (vmId: VmId) {
    if (browsers.size >= MAX_BROWSERS) return yield* new VmBrowserError({ reason: "browsers" });
    const executable = yield* previewBrowser.executable;
    const scope = yield* Scope.fork(layerScope);
    return yield* Effect.gen(function* () {
      const running = yield* launch(vmId, executable);
      const browser: VmBrowser = {
        ...running,
        scope,
        tabs: new Set(),
        hiding: yield* FiberHandle.make(),
      };
      // First of all, since a tab released into the closed handle would interrupt its caller.
      yield* Effect.addFinalizer(() => Effect.sync(() => browser.tabs.clear()));
      browsers.set(vmId, browser);
      return browser;
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
  });

  const openTab: VmBrowsers["Service"]["openTab"] = Effect.fn("VmBrowsers.openTab")(
    function* (threadId) {
      const vmId = yield* vmIdOf(threadId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.mapError((cause) => new VmBrowserError({ reason: "launch", cause })),
      );
      return yield* lock.withPermit(
        Effect.gen(function* () {
          let running = browsers.get(vmId);
          // One whose process is gone has no pages left to close it.
          if (running !== undefined && !running.context.browser()?.isConnected()) {
            yield* close(vmId, running);
            running = undefined;
          }
          const browser = running ?? (yield* start(vmId));
          if (browser.tabs.size >= MAX_TABS_PER_VM) {
            return yield* new VmBrowserError({ reason: "tabs" });
          }
          const tab = { visible: false };
          browser.tabs.add(tab);
          yield* FiberHandle.clear(browser.hiding);
          yield* browser.proxy.setAwake(true);
          yield* settle(browser);
          return {
            context: browser.context,
            setVisible: (visible) =>
              Effect.suspend(() => {
                tab.visible = visible;
                return browser.tabs.has(tab) ? settle(browser) : Effect.void;
              }),
            release: lock.withPermit(
              Effect.suspend(() => {
                if (!browser.tabs.delete(tab)) return Effect.void;
                return browser.tabs.size === 0 ? close(vmId, browser) : settle(browser);
              }),
            ),
          } satisfies VmBrowserTab;
        }),
      );
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );

  return VmBrowsers.of({ openTab });
});

export const layer = Layer.effect(VmBrowsers, make);
