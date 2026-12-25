import {
  captureWith,
  type CaptureInput,
  HtmlRenderBrowserError,
  measureWith,
  type MeasureInput,
  type OpenCdpPage,
  type PageProxy,
  unexpectedResult,
} from "@t3tools/shared/htmlPageDrawing";
import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const CAPTURE_TIMEOUT = "20 seconds";
// Every connection goes to a proxy whose name never resolves, so it fails at once and sends
// nothing. The rule covers IP addresses too, and keeps the proxy's own name from being looked up.
export const NO_NETWORK_ARGS = [
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--proxy-server=socks5://no-network.invalid:1",
  // Loopback would otherwise skip the proxy.
  "--proxy-bypass-list=<-loopback>",
  // WebRTC would otherwise send UDP, which no proxy carries.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // WebRTC would otherwise look up `.local` names by multicast, past the proxy and the rule.
  "--disable-features=WebRtcHideLocalIpsWithMdns",
];
/**
 * NO_NETWORK_ARGS with a working proxy on 127.0.0.1 in place of the dead one. Still no name is
 * looked up here, and nothing goes around the proxy: it decides what the page reaches.
 */
const proxiedNetworkArgs = (port: number) => [
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  `--proxy-server=http://127.0.0.1:${port}`,
  ...NO_NETWORK_ARGS.slice(2),
  // Chrome's own requests would otherwise reach the proxy too.
  "--disable-background-networking",
];

// Read before anything is parsed, or a page that logs 500 MB takes the server to 2 GB. A reply gets
// room for the largest screenshot; what a page writes into an event does not.
const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_REPLY_CHARS = 64 * 1024 * 1024;
const CONSOLE_EVENT_START = /^\{"method":"(?:Runtime|Log)\./;
const OVERSIZED_CONSOLE_NOTE = {
  level: "warning",
  text: "The page logged a message that is too long to read.",
};
const REPLY_START = /^\{"id":(\d+)[,}]/;

const textEncoder = new TextEncoder();

const CdpMessage = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeCdpMessage = Schema.decodeUnknownOption(CdpMessage);
const encodeCdpCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const Ignored = Schema.Unknown;

// Effect's spawner names the signal that ended a child only in its error message.
const EXIT_SIGNAL = /signal: '(SIG[A-Z0-9]+)'/;

type BrowserFailure = HtmlRenderBrowserError;

/** Holds the browser and all it starts to `memoryMaxBytes`, where systemd scopes exist. */
export interface BrowserLimit {
  readonly agentScope: AgentScopeShape;
  readonly memoryMaxBytes: number;
}

// CDP pipe uses fd 3 in, fd 4 out and NUL-delimited JSON.
const launchBrowser = Effect.fnUntraced(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly proxy?: PageProxy | undefined;
  readonly limit?: BrowserLimit | undefined;
  readonly profileDirectory: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const chromeArgs = [
    "--headless=new",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--hide-scrollbars",
    "--mute-audio",
    "--block-new-web-contents",
    ...(input.proxy === undefined ? NO_NETWORK_ARGS : proxiedNetworkArgs(input.proxy.port)),
    ...(input.noSandbox ? ["--no-sandbox"] : []),
    `--user-data-dir=${input.profileDirectory}`,
    "about:blank",
  ];
  const { command, args, unit } =
    input.limit === undefined
      ? { command: input.executable, args: chromeArgs, unit: undefined }
      : yield* input.limit.agentScope.wrap({
          command: input.executable,
          args: chromeArgs,
          name: "vm-page",
          memoryMaxBytes: input.limit.memoryMaxBytes,
        });
  if (input.limit !== undefined && unit !== undefined) {
    const { agentScope } = input.limit;
    // Runs after the browser's own release, for whatever that left.
    yield* Effect.addFinalizer(() => agentScope.stop(unit));
  }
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
    .pipe(
      Effect.mapError(
        (cause) =>
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
      ),
      // Node throws some spawn errors synchronously, such as `spawn UNKNOWN`
      // when policy blocks the executable; `mapError` cannot catch those.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
        ),
      ),
    );

  let stderrTail = "";
  const stderrReader = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + text).slice(-2_048);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const pending = new Map<
    number,
    { readonly method: string; readonly reply: Deferred.Deferred<unknown, BrowserFailure> }
  >();
  const pages = new Map<string, Parameters<OpenCdpPage>[0]>();
  const disconnection = yield* Deferred.make<never, BrowserFailure>();
  let disconnected: BrowserFailure | undefined;
  let nextId = 0;

  const post = (method: string, params: Record<string, unknown>, sessionId?: string) =>
    Queue.offer(
      outgoing,
      new TextEncoder().encode(
        `${encodeCdpCommand({ id: ++nextId, method, params, sessionId })}\0`,
      ),
    ).pipe(Effect.asVoid);

  // Queue shared body bytes between JSON halves to avoid copies across capture widths.
  const fulfillPage = (sessionId: string, requestId: string, body: Uint8Array) =>
    Queue.offerAll(outgoing, [
      textEncoder.encode(
        `{"id":${++nextId},"sessionId":${JSON.stringify(sessionId)},"method":"Fetch.fulfillRequest","params":{"requestId":${JSON.stringify(requestId)},"responseCode":200,"responseHeaders":[{"name":"Content-Type","value":"text/html; charset=utf-8"}],"body":"`,
      ),
      body,
      textEncoder.encode('"}}\0'),
    ]).pipe(Effect.asVoid);

  // Incoming messages share the session span; frame acknowledgements are frequent.
  const receive = Effect.fnUntraced(function* (raw: string) {
    const message = Option.getOrUndefined(decodeCdpMessage(raw));
    if (message?.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (!waiter) return yield* Effect.void;
      return yield* message.error
        ? Deferred.fail(
            waiter.reply,
            new HtmlRenderBrowserError({
              reason: `${waiter.method} failed`,
              cause: message.error.message,
            }),
          )
        : Deferred.succeed(waiter.reply, message.result);
    }
    const onEvent = message?.sessionId === undefined ? undefined : pages.get(message.sessionId);
    return yield* onEvent && message?.method
      ? onEvent(message.method, message.params)
      : Effect.void;
  });

  // Startup aborts close the pipe; let stderr drain to recover the reason.
  const disconnect = Effect.gen(function* () {
    yield* Fiber.await(stderrReader).pipe(Effect.timeout("1 second"), Effect.ignore);
    const exit = yield* child.exitCode.pipe(
      Effect.map((code): { exitCode?: number; signal?: string; cause?: unknown } => ({
        exitCode: code,
      })),
      Effect.catch((error) => {
        const signal = EXIT_SIGNAL.exec(String(error.cause))?.[1];
        return Effect.succeed(signal === undefined ? { cause: error } : { signal, cause: error });
      }),
      Effect.timeoutOption("1 second"),
    );
    const error = new HtmlRenderBrowserError({
      reason:
        input.limit === undefined || unit === undefined
          ? "the browser exited unexpectedly"
          : `the browser exited unexpectedly, which it does when the page uses more than ${input.limit.memoryMaxBytes / 1024 ** 3} GiB of memory`,
      output: stderrTail,
      ...Option.getOrElse(exit, () => ({})),
    });
    disconnected = error;
    const waiters = [...pending.values()];
    pending.clear();
    yield* Effect.forEach(waiters, ({ reply }) => Deferred.fail(reply, error), { discard: true });
    yield* Deferred.fail(disconnection, error);
  });

  // Never parsed: a reply fails its call, and a console event leaves the page's author a note.
  const receiveOversized = (start: string) => {
    const id = Number(REPLY_START.exec(start)?.[1]);
    const waiter = pending.get(id);
    if (waiter !== undefined) {
      pending.delete(id);
      return Deferred.fail(
        waiter.reply,
        new HtmlRenderBrowserError({ reason: `${waiter.method} returned too much` }),
      );
    }
    if (!CONSOLE_EVENT_START.test(start)) return Effect.void;
    return Effect.forEach(
      pages.values(),
      (onEvent) => onEvent("Log.entryAdded", { entry: OVERSIZED_CONSOLE_NOTE }),
      { discard: true },
    );
  };

  // Chunks may split messages; screenshot replies span many chunks.
  let partial: Array<string> = [];
  let partialChars = 0;
  let maxChars = MAX_EVENT_CHARS;
  let oversized: string | undefined;
  const append = (text: string) => {
    if (oversized !== undefined) return;
    partial.push(text);
    partialChars += text.length;
    if (partialChars <= maxChars) return;
    const start = partial.join("").slice(0, 64);
    if (maxChars === MAX_EVENT_CHARS && REPLY_START.test(start)) {
      maxChars = MAX_REPLY_CHARS;
      if (partialChars <= maxChars) return;
    }
    oversized = start;
    partial = [];
  };
  const endMessage = () => {
    const message =
      oversized === undefined ? { raw: partial.join("") } : { oversizedStart: oversized };
    partial = [];
    partialChars = 0;
    maxChars = MAX_EVENT_CHARS;
    oversized = undefined;
    return message;
  };
  yield* child.getOutputFd(4).pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => {
      const complete: Array<ReturnType<typeof endMessage>> = [];
      let start = 0;
      for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", start)) {
        append(text.slice(start, end));
        complete.push(endMessage());
        start = end + 1;
      }
      if (start < text.length) append(text.slice(start));
      return Effect.forEach(
        complete,
        ({ raw, oversizedStart }) =>
          raw === undefined ? receiveOversized(oversizedStart) : receive(raw),
        { discard: true },
      );
    }),
    Effect.ignore,
    Effect.andThen(disconnect),
    Effect.forkScoped,
  );

  // Signals can miss a confined browser (AppArmor in LXC), so ask it to quit first.
  // Runs before the spawn's release, which still signals a browser that stays up.
  yield* Effect.addFinalizer(() =>
    disconnected
      ? Effect.void
      : post("Browser.close", {}).pipe(
          Effect.andThen(child.exitCode),
          Effect.timeout("2 seconds"),
          Effect.ignore,
        ),
  );

  const send = Effect.fn("headlessChrome.send")(function* <A>(
    method: string,
    params: Record<string, unknown>,
    result: Schema.Decoder<A>,
    sessionId?: string,
  ) {
    if (disconnected) return yield* disconnected;
    const id = ++nextId;
    const reply = yield* Deferred.make<unknown, BrowserFailure>();
    pending.set(id, { method, reply });
    const message = encodeCdpCommand({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    yield* Queue.offer(outgoing, new TextEncoder().encode(`${message}\0`));
    return yield* Deferred.await(reply).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(result)),
      Effect.mapError((error) =>
        error._tag === "HtmlRenderBrowserError" ? error : unexpectedResult(method, error),
      ),
    );
  });

  // Chrome's default context can stall Fetch interception during navigation.
  const { browserContextId } = yield* send(
    "Target.createBrowserContext",
    {},
    Schema.Struct({ browserContextId: Schema.String }),
  );

  const openPage: OpenCdpPage = Effect.fnUntraced(function* (onEvent) {
    const { targetId } = yield* send(
      "Target.createTarget",
      { url: "about:blank", browserContextId },
      Schema.Struct({ targetId: Schema.String }),
    );
    yield* Effect.addFinalizer(() =>
      send("Target.closeTarget", { targetId }, Ignored).pipe(
        Effect.timeout("2 seconds"),
        Effect.ignore,
      ),
    );
    const { sessionId } = yield* Effect.acquireRelease(
      send(
        "Target.attachToTarget",
        { targetId, flatten: true },
        Schema.Struct({ sessionId: Schema.String }),
      ).pipe(Effect.tap(({ sessionId }) => Effect.sync(() => pages.set(sessionId, onEvent)))),
      ({ sessionId }) => Effect.sync(() => pages.delete(sessionId)),
    );
    return {
      // A page target's id is its main frame's id.
      mainFrameId: targetId,
      send: (method, params) => send(method, params, Ignored, sessionId),
      post: (method, params) => post(method, params, sessionId),
      fulfill: (requestId, body) => fulfillPage(sessionId, requestId, body),
      lost: Deferred.await(disconnection),
    };
  });

  return openPage;
});

const scratchDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "t3-html-preview-" }),
    (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "a temporary directory could not be created", cause }),
    ),
  );
});

interface BrowserLaunch {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly proxy?: PageProxy | undefined;
  readonly limit?: BrowserLimit | undefined;
}

const launchScratchBrowser = Effect.fnUntraced(function* (input: BrowserLaunch) {
  const path = yield* Path.Path;
  const directory = yield* scratchDirectory;
  return yield* launchBrowser({
    executable: input.executable,
    noSandbox: input.noSandbox,
    proxy: input.proxy,
    limit: input.limit,
    profileDirectory: path.join(directory, "profile"),
  });
});

export const captureHtmlScreenshot = Effect.fn("headlessChrome.captureHtmlScreenshot")(
  function* (input: BrowserLaunch & CaptureInput) {
    return yield* captureWith(yield* launchScratchBrowser(input), input);
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CAPTURE_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new HtmlRenderBrowserError({
          reason: `the page did not finish loading within ${CAPTURE_TIMEOUT}`,
        }),
      ),
  }),
);

export const measureHtmlHeights = Effect.fn("headlessChrome.measureHtmlHeights")(function* (
  input: BrowserLaunch & MeasureInput,
) {
  return yield* measureWith(yield* launchScratchBrowser(input), input);
}, Effect.scoped);
