/**
 * The browsers that draw the servers of VMs, one per VM and none shared with the user's own tabs. Its
 * pages are the guest's, so each runs in Chrome's sandbox under a memory limit, keeps nothing on
 * disk, and has no network but `VmNetworkProxy.servePreview`. In the Flatpak this server can't make
 * a sandbox, so the desktop app runs them.
 */
import * as NodeOS from "node:os";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmId } from "@t3tools/contracts/vm";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { vmBrowserArgs } from "@t3tools/shared/headlessChromeArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { BrowserContext, Page } from "playwright-core";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { vmIdOf } from "../vm/VmMembers.ts";
import * as VmNetworkProxy from "../vm/VmNetworkProxy.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import { openDesktopVmBrowser } from "./desktopVmBrowser.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { connectBrowser } from "./ServerBrowserContexts.ts";
import { makeMessageReader, makeTransport } from "./vmBrowserTransport.ts";

const MEMORY_BYTES = 2 * 1024 ** 3;
const MAX_BROWSERS = 8;
const MAX_TABS_PER_VM = 8;
/** How long a hidden page still reaches its VM, so a look at another panel doesn't reload it. */
const HIDDEN_GRACE = "30 seconds";
const DIRECTORY_PREFIX = "t3-vm-browser-";
/** Each carries the pid of its server. */
const LEFTOVER = /^t3-vm-browser-(\d+)-/u;
const LAUNCH_TIMEOUT = "30 seconds";

export class VmBrowserError extends Schema.TaggedError<VmBrowserError>()("VmBrowserError", {
  reason: Schema.Literals(["limit", "desktop", "sandbox", "tabs", "browsers", "root", "launch"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "limit":
        return "This server can't limit the memory of a VM's browser, which needs a systemd user manager, so it doesn't open a VM's servers.";
      case "desktop":
        return "In the Flatpak a VM's servers open only while the F10 Code app itself runs this server.";
      case "sandbox":
        return "This computer's Flatpak can't give a VM's browser a sandbox of its own, and a VM's servers are never opened without it. Update Flatpak and the system.";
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

const launchFailed = (cause: unknown) => new VmBrowserError({ reason: "launch", cause });

/** Playwright never settles a new page of a browser that ends meanwhile, and this rejects. */
type NewPage = () => Promise<Page>;

export interface VmBrowserTab {
  readonly context: BrowserContext;
  readonly newPage: NewPage;
  /** Whether someone looks at it now. A new tab counts as just hidden. */
  readonly setVisible: (visible: boolean) => Effect.Effect<void>;
  /** Its page is gone. The browser and all it kept go with the VM's last tab. */
  readonly release: Effect.Effect<void>;
  /** Its page won't go, so the browser does, with the VM's other tabs. */
  readonly end: Effect.Effect<void>;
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

// Chrome waits while the server is behind, so no page takes more than its share of the server's one
// thread.
const MESSAGES_PER_SECOND = 4_000;
const CHARS_PER_SECOND = 48 * 1024 * 1024;
const BURST_SECONDS = 4;
/** What a message costs that never gets to Playwright. */
const DROPPED = 1 / 8;

/** Waits once a page's messages outrun what the server gives them. */
const makeBudget = Effect.gen(function* () {
  let messages = MESSAGES_PER_SECOND * BURST_SECONDS;
  let chars = CHARS_PER_SECOND * BURST_SECONDS;
  let filledAt = yield* Clock.currentTimeMillis;
  return Effect.fnUntraced(function* (count: number, length: number) {
    const now = yield* Clock.currentTimeMillis;
    const seconds = Math.max(0, now - filledAt) / 1000;
    filledAt = now;
    messages =
      Math.min(MESSAGES_PER_SECOND * BURST_SECONDS, messages + seconds * MESSAGES_PER_SECOND) -
      count;
    chars = Math.min(CHARS_PER_SECOND * BURST_SECONDS, chars + seconds * CHARS_PER_SECOND) - length;
    const behind = Math.max(-messages / MESSAGES_PER_SECOND, -chars / CHARS_PER_SECOND);
    if (behind > 0) yield* Effect.sleep(Math.ceil(behind * 1000) + 20);
  });
});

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

/** Playwright on a browser's debugging pipe, whose writes are taken from `outgoing`. */
const drive = Effect.fnUntraced(function* <E>(
  outgoing: Queue.Enqueue<Uint8Array>,
  output: Stream.Stream<Uint8Array, E>,
) {
  const { transport, deliver, check } = makeTransport(outgoing);
  const read = makeMessageReader();
  const spend = yield* makeBudget;
  const ended = yield* Deferred.make<void>();
  yield* output.pipe(
    Stream.decodeText(),
    Stream.runForEach(
      Effect.fnUntraced(function* (text) {
        let ended = true;
        for (const message of read(text)) {
          // Playwright expects each message in a task of its own.
          const outcome = yield* Effect.callback<ReturnType<typeof deliver>>((resume) => {
            setImmediate(() => resume(Effect.succeed(deliver(message))));
          });
          if (outcome === "ended") continue;
          ended = false;
          yield* spend(outcome === "given" ? 1 : DROPPED, 0);
        }
        // What a page said before its end is all that keeps the others waiting.
        if (!ended) yield* spend(0, text.length);
      }),
    ),
    Effect.ignore,
    Effect.raceFirst(
      Effect.sync(check).pipe(
        Effect.repeat({ schedule: Schedule.spaced("1 second"), until: (lost) => lost }),
        Effect.andThen(Effect.logWarning("A page jammed a VM's browser, which ends")),
      ),
    ),
    Effect.ensuring(
      Effect.suspend(() => {
        transport.onclose?.();
        return Deferred.succeed(ended, undefined);
      }),
    ),
    Effect.forkScoped,
  );
  return yield* Effect.tryPromise({
    try: async () => {
      const context = await connectBrowser(transport);
      const lost = new Promise<never>((_, reject) => {
        context.once("close", () => reject(new Error("The browser ended.")));
      });
      lost.catch(() => {});
      const newPage: NewPage = () => Promise.race([context.newPage(), lost]);
      return { context, newPage };
    },
    catch: launchFailed,
  }).pipe(
    Effect.raceFirst(
      Deferred.await(ended).pipe(Effect.andThen(Effect.fail(launchFailed(undefined)))),
    ),
    Effect.timeoutOrElse({
      duration: LAUNCH_TIMEOUT,
      orElse: () => Effect.fail(launchFailed("timeout")),
    }),
  );
});

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** What a server that crashed left behind. Other servers of this computer keep theirs here too. */
const removeLeftovers = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = NodeOS.tmpdir();
  const user = process.getuid?.();
  const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const left = names.filter((name) => {
    const pid = Number(LEFTOVER.exec(name)?.[1] ?? Number.NaN);
    return pid === process.pid || (Number.isSafeInteger(pid) && !isRunning(pid));
  });
  yield* Effect.forEach(
    left,
    (name) =>
      fileSystem.stat(path.join(directory, name)).pipe(
        Effect.flatMap(({ uid }) =>
          Option.getOrUndefined(uid) === user
            ? fileSystem.remove(path.join(directory, name), { recursive: true })
            : Effect.void,
        ),
        Effect.ignore,
      ),
    { discard: true },
  ).pipe(Effect.forkScoped);
});

const make = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const network = yield* VmNetworkProxy.VmNetworkProxy;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const agentScope = yield* AgentScope;
  const desktop = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const inFlatpak = yield* HostProcess.InFlatpak;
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
    readonly newPage: NewPage;
    readonly proxy: VmPreviewProxy;
  }

  const serveProxy = (vmId: VmId) =>
    network
      .servePreview(vmId)
      .pipe(Effect.provideService(VmRuntime, runtime), Effect.mapError(launchFailed));

  const launchInDesktop = Effect.fn("VmBrowsers.launchInDesktop")(function* (vmId: VmId) {
    if (!desktop.available) return yield* new VmBrowserError({ reason: "desktop" });
    const proxy = yield* serveProxy(vmId);
    const browser = yield* openDesktopVmBrowser(desktop, proxy.port).pipe(
      Effect.catchTags({
        DesktopVmBrowserError: (cause) =>
          Effect.logWarning("The desktop app could not start a VM's browser", { cause }).pipe(
            Effect.andThen(Effect.fail(new VmBrowserError({ reason: cause.reason, cause }))),
          ),
      }),
    );
    const outgoing = yield* Queue.unbounded<Uint8Array>();
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.runForEach(browser.write),
      Effect.ignore,
      Effect.forkScoped,
    );
    return { ...(yield* drive(outgoing, browser.output)), proxy };
  });

  const launchHere = Effect.fn("VmBrowsers.launchHere")(function* (vmId: VmId, executable: string) {
    const proxy = yield* serveProxy(vmId);
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: `${DIRECTORY_PREFIX}${process.pid}-` })
      .pipe(Effect.mapError(launchFailed));
    const { command, args, unit } = yield* agentScope.wrap({
      command: "/usr/bin/env",
      args: [
        ...browserEnvironment(directory),
        executable,
        ...vmBrowserArgs(proxy.port),
        `--user-data-dir=${path.join(directory, "profile")}`,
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
      .pipe(Effect.mapError(launchFailed));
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
    const driven = yield* drive(outgoing, child.getOutputFd(4)).pipe(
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
    return { ...driven, proxy };
  });

  interface VmBrowser extends RunningBrowser {
    readonly scope: Scope.Closeable;
    readonly tabs: Set<{ visible: boolean }>;
    readonly hiding: FiberHandle.FiberHandle;
  }
  /** A VM's browser and whoever waits to change it. A VM that is slow to answer delays no other. */
  interface Place {
    readonly lock: Semaphore.Semaphore;
    waiting: number;
    browser: VmBrowser | undefined;
  }
  const places = new Map<VmId, Place>();
  /** Those starting or running. One that closes still holds its slot, for which a start waits. */
  const counted = new Set<Place>();
  const slots = yield* Semaphore.make(MAX_BROWSERS);

  const holding = <A, E, R>(vmId: VmId, use: (place: Place) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const place: Place = places.get(vmId) ?? {
          lock: Semaphore.makeUnsafe(1),
          waiting: 0,
          browser: undefined,
        };
        places.set(vmId, place);
        place.waiting += 1;
        return place;
      }),
      (place) => place.lock.withPermit(use(place)),
      (place) =>
        Effect.sync(() => {
          place.waiting -= 1;
          if (place.waiting === 0 && place.browser === undefined) places.delete(vmId);
        }),
    );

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

  const close = (place: Place, scope: Scope.Closeable) =>
    Effect.suspend(() => {
      place.browser = undefined;
      counted.delete(place);
      return Scope.close(scope, Exit.void);
    }).pipe(Effect.uninterruptible);

  const start = Effect.fnUntraced(function* (place: Place, vmId: VmId) {
    if (counted.size >= MAX_BROWSERS) return yield* new VmBrowserError({ reason: "browsers" });
    counted.add(place);
    const scope = yield* Scope.fork(layerScope);
    return yield* Effect.gen(function* () {
      const executable = inFlatpak ? undefined : yield* previewBrowser.executable;
      yield* Effect.acquireRelease(slots.take(1), () => slots.release(1), { interruptible: true });
      const running =
        executable === undefined
          ? yield* launchInDesktop(vmId)
          : yield* launchHere(vmId, executable);
      const browser: VmBrowser = {
        ...running,
        scope,
        tabs: new Set(),
        hiding: yield* FiberHandle.make(),
      };
      // First of all, since a tab released into the closed handle would interrupt its caller.
      yield* Effect.addFinalizer(() => Effect.sync(() => browser.tabs.clear()));
      place.browser = browser;
      return browser;
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => close(place, scope)),
    );
  });

  const openTab: VmBrowsers["Service"]["openTab"] = Effect.fn("VmBrowsers.openTab")(
    function* (threadId) {
      const vmId = yield* vmIdOf(threadId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.mapError((cause) => new VmBrowserError({ reason: "launch", cause })),
      );
      return yield* holding(
        vmId,
        Effect.fnUntraced(function* (place) {
          // One whose process is gone has no pages left to close it.
          if (place.browser && !place.browser.context.browser()?.isConnected()) {
            yield* close(place, place.browser.scope);
          }
          const browser = place.browser ?? (yield* start(place, vmId));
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
            newPage: browser.newPage,
            setVisible: (visible) =>
              Effect.suspend(() => {
                tab.visible = visible;
                return browser.tabs.has(tab) ? settle(browser) : Effect.void;
              }),
            release: holding(vmId, (current) => {
              if (!browser.tabs.delete(tab)) return Effect.void;
              return browser.tabs.size === 0 ? close(current, browser.scope) : settle(browser);
            }),
            end: holding(vmId, (current) =>
              current.browser === browser ? close(current, browser.scope) : Effect.void,
            ),
          } satisfies VmBrowserTab;
        }),
      );
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );

  yield* removeLeftovers.pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  return VmBrowsers.of({ openTab });
});

export const layer = Layer.effect(VmBrowsers, make);
