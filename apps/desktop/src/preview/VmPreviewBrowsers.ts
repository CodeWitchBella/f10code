// oxlint-disable effecttsgo/node-builtin-import -- Node joins the browser's pipes and sockets without this process reading them.
/**
 * The browsers of VMs' servers in the Flatpak, where only main can start one with a sandbox. The
 * server is trusted less than main, so it chooses nothing but two ports on 127.0.0.1: which browser
 * runs, its flags, folders and limits are set here and in packaging/flatpak/f10-vm-browser.py, and
 * what passes between the server and the browser is never read.
 */
import * as PreviewBrowser from "@t3tools/host-files/preview-browser";
import {
  VM_BROWSER_CONNECTION,
  type DesktopBrowserCommand,
  type DesktopBrowserEvent,
} from "@t3tools/contracts/desktopBrowser";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vmBrowserArgs } from "@t3tools/shared/headlessChromeArgs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

const LAUNCHER = "/app/libexec/f10-vm-browser/launch.py";
/** Within the browser's own network; as in the launcher. */
const PROXY_PORT = 1080;
/** The launcher's exit code when Flatpak, zypak or the kernel gave the browser less of a sandbox. */
const EXIT_SANDBOX = 4;
const MAX_BROWSERS = 8;
const MAX_KNOWN = 2 * MAX_BROWSERS;
/** The proxy's own limit. */
const MAX_CONNECTIONS = 128;

type StartRequest = Extract<DesktopBrowserCommand, { type: "startVmBrowser" }>;
type Failure = Extract<DesktopBrowserEvent, { type: "vmBrowserFailed" }>["reason"];
type Answer = (event: DesktopBrowserEvent) => void;

class VmPreviewBrowserError extends Schema.TaggedError<VmPreviewBrowserError>()(
  "VmPreviewBrowserError",
  { reason: Schema.Literals(["sandbox", "launch"]), detail: Schema.String },
) {}

const failed =
  (detail: string, reason: "sandbox" | "launch" = "launch") =>
  (cause: unknown) =>
    new VmPreviewBrowserError({
      reason,
      detail: cause instanceof Error ? `${detail}: ${cause.message}` : detail,
    });

/**
 * For streams whose end shows in another way. Each keeps it as its `error` listener for good, since a
 * pipeline that is over lets a late reset through, which would end main.
 */
const ignore = () => {};

/** Says `greeting` first, by which the server knows its own desktop and what the connection is for. */
const connect = (port: number, greeting: string) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Socket, VmPreviewBrowserError>((resume) => {
      const socket = NodeNet.connect({ host: "127.0.0.1", port, noDelay: true });
      socket.once("connect", () => {
        socket.write(greeting);
        resume(Effect.succeed(socket));
      });
      socket.on("error", (cause) =>
        resume(Effect.fail(failed("the server could not be reached")(cause))),
      );
      return Effect.sync(() => socket.destroy());
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );

const closed = (socket: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (socket.destroyed) return resume(Effect.void);
    socket.once("close", () => resume(Effect.void));
  });

/** The socket that the browser's sandbox has instead of a network. */
const serveProxy = Effect.fnUntraced(function* (folder: string, port: number) {
  // Through the open folder, since a socket's own path may have only 107 bytes.
  const directory = yield* Effect.acquireRelease(
    Effect.try({
      try: () => NodeFS.openSync(folder, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY),
      catch: failed("the browser's folder could not be opened"),
    }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  );
  const connections = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    const proxy = NodeNet.connect({ host: "127.0.0.1", port, allowHalfOpen: true, noDelay: true });
    for (const end of [socket, proxy]) {
      connections.add(end);
      end.on("error", ignore).once("close", () => connections.delete(end));
    }
    NodeStream.pipeline(socket, proxy, ignore);
    NodeStream.pipeline(proxy, socket, ignore);
  });
  server.maxConnections = MAX_CONNECTIONS;
  yield* Effect.acquireRelease(
    Effect.callback<void, VmPreviewBrowserError>((resume) => {
      server.on("error", (cause) =>
        resume(Effect.fail(failed("the proxy's socket could not be opened")(cause))),
      );
      server.listen(`/proc/self/fd/${directory}/proxy`, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        for (const socket of connections) socket.destroy();
      }),
  );
});

interface Launched {
  readonly child: NodeChildProcess.ChildProcess;
  readonly input: NodeStream.Writable;
  readonly output: NodeStream.Readable;
  readonly ready: Deferred.Deferred<void>;
  readonly ended: Deferred.Deferred<never, VmPreviewBrowserError>;
}

const launch = (folder: string, chrome: string, environment: NodeJS.ProcessEnv) =>
  Effect.acquireRelease(
    Effect.sync((): Launched => {
      const ready = Deferred.makeUnsafe<void>();
      const ended = Deferred.makeUnsafe<never, VmPreviewBrowserError>();
      const child = NodeChildProcess.spawn(
        "/usr/bin/python3",
        ["-I", LAUNCHER, "start", folder, chrome, ...vmBrowserArgs(PROXY_PORT)],
        {
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
          // Without zypak's own variables, which are for main's processes.
          env: { DBUS_SESSION_BUS_ADDRESS: environment.DBUS_SESSION_BUS_ADDRESS },
        },
      );
      for (const stream of child.stdio) stream!.on("error", ignore);
      const [input, output] = child.stdio.slice(3) as unknown as [NodeNet.Socket, NodeNet.Socket];
      let said = "";
      child.stderr!.setEncoding("utf8").on("data", (text: string) => {
        said = (said + text).slice(-2_048);
      });
      child.stdout!.once("data", () => Deferred.doneUnsafe(ready, Effect.void));
      const end = (detail: string, reason: "sandbox" | "launch") =>
        Deferred.doneUnsafe(ended, Effect.fail(new VmPreviewBrowserError({ reason, detail })));
      child.on("error", (cause) => end(cause.message, "launch"));
      child.once("close", (code) =>
        // Its own reason, among whatever Chrome printed.
        end(
          /^f10-vm-browser: (.*)$/m.exec(said)?.[1] ?? (said.trim() || `exit code ${code}`),
          code === EXIT_SANDBOX ? "sandbox" : "launch",
        ),
      );
      return { child, input, output, ready, ended };
    }),
    // The launcher ends all it started once its stdin closes, or with the process that has it.
    ({ child, ended }) =>
      Effect.sync(() => child.stdin!.destroy()).pipe(
        Effect.andThen(Deferred.await(ended)),
        Effect.catchTags({
          // Its own end shows as a lost browser in the app, and here as what ended it.
          VmPreviewBrowserError: ({ detail }) =>
            child.exitCode === 0
              ? Effect.void
              : Effect.logWarning("A VM's browser ended", { detail }),
        }),
        Effect.timeoutOption("2 seconds"),
        Effect.andThen(Effect.sync(() => child.kill("SIGKILL"))),
      ),
  );

export interface VmPreviewBrowsers {
  readonly start: (request: StartRequest, answer: Answer) => void;
  /** The server that asked for them is gone. */
  readonly endAll: () => void;
}

export const makeVmPreviewBrowsers = Effect.fn("VmPreviewBrowsers.make")(function* (
  /** Out of the server's reach, or it could swap the browser or a socket's folder. */
  privateDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const environment = yield* HostProcess.Environment;
  const browser = yield* PreviewBrowser.makePreviewBrowser({
    baseDir: privateDirectory,
    // The only name of a folder outside the app that zypak shows Chrome's sandboxed processes.
    folderName: "WidevineCdm",
    // Only a person looking at a tab asks for it, who should see that it downloads.
    wait: "2 seconds",
  });
  const folders = path.join(privateDirectory, "vm-browsers");
  // What an app that crashed left. Its browsers ended with it.
  const prepared = yield* Effect.cached(
    fileSystem
      .remove(folders, { recursive: true, force: true })
      .pipe(Effect.andThen(fileSystem.makeDirectory(folders, { recursive: true, mode: 0o700 }))),
  );
  const slots = yield* Semaphore.make(MAX_BROWSERS);
  /** Each request's end, done when its browser has to go. */
  const known = new Map<string, Deferred.Deferred<void>>();

  const run = Effect.fn("VmPreviewBrowsers.run")(function* (
    request: StartRequest,
    answer: Answer,
    stopped: Deferred.Deferred<void>,
  ) {
    const { requestId, cdpPort, proxyPort } = request;
    const server = yield* connect(cdpPort, `${requestId}${VM_BROWSER_CONNECTION.pipe}`);
    // Nothing is said here, only its end counts: main doesn't see that of `server` while Chrome's pipe
    // is full, because it doesn't read from it then.
    const life = yield* connect(cdpPort, `${requestId}${VM_BROWSER_CONNECTION.life}`);
    life.on("data", () => life.destroy());
    yield* Effect.gen(function* () {
      const executable = yield* browser.executable;
      yield* Effect.acquireRelease(slots.take(1), () => slots.release(1), { interruptible: true });
      yield* prepared;
      const folder = yield* fileSystem.makeTempDirectoryScoped({ directory: folders });
      yield* serveProxy(folder, proxyPort);
      const { input, output, ready, ended } = yield* launch(
        folder,
        path.dirname(executable),
        environment,
      );
      yield* Effect.raceFirst(Deferred.await(ready), Deferred.await(ended));
      NodeStream.pipeline(server, input, ignore);
      NodeStream.pipeline(output, server, ignore);
      answer({ type: "vmBrowserStarted", requestId });
      yield* Effect.ignore(Deferred.await(ended));
    }).pipe(
      Effect.raceFirst(closed(server)),
      Effect.raceFirst(closed(life)),
      Effect.raceFirst(Deferred.await(stopped)),
    );
  }, Effect.scoped);

  const start: VmPreviewBrowsers["start"] = (request, answer) => {
    const { requestId } = request;
    const fail = (reason: Failure, detail: string) =>
      Effect.sync(() => answer({ type: "vmBrowserFailed", requestId, reason, detail }));
    if (known.has(requestId)) return;
    if (known.size >= MAX_KNOWN) {
      return void runFork(fail("launch", "too many browsers are starting"));
    }
    const stopped = Deferred.makeUnsafe<void>();
    known.set(requestId, stopped);
    runFork(
      run(request, answer, stopped).pipe(
        Effect.catchTags({
          PreviewBrowserInstallingError: ({ downloadedBytes, totalBytes, unpacking }) =>
            Effect.sync(() =>
              answer({
                type: "vmBrowserInstalling",
                requestId,
                downloadedBytes,
                totalBytes,
                unpacking,
              }),
            ),
          PreviewBrowserInstallError: ({ detail }) => fail("install", detail),
          PreviewBrowserUnsupportedError: ({ message }) => fail("install", message),
          PlatformError: ({ message }) => fail("launch", message),
          VmPreviewBrowserError: ({ reason, detail }) => fail(reason, detail),
        }),
        Effect.catchCause((cause) => Effect.logError("A VM's browser failed", { cause })),
        Effect.ensuring(Effect.sync(() => known.delete(requestId))),
      ),
    );
  };

  const endAll = () => {
    for (const stopped of known.values()) Deferred.doneUnsafe(stopped, Effect.void);
  };

  return { start, endAll } satisfies VmPreviewBrowsers;
});
