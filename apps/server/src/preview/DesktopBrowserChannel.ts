/** Hands Playwright an in-process CDP transport that relays desktop debugger frames over bootstrap fds. */
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  type DesktopBrowserCommand as DesktopBrowserCommandType,
  type DesktopBrowserEvent as DesktopBrowserEventType,
} from "@t3tools/contracts/desktopBrowser";
import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- An id for each request, made without a failure to handle.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import type { ConnectOverCDPTransport } from "playwright-core";

import * as ServerConfig from "../config.ts";
import {
  endCutLine,
  writeAllToFileDescriptor,
} from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopBrowserEvent));
const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.ObjectKeyword));
type PageCommand = Extract<DesktopBrowserCommandType, { type: "drawPage" | "measurePage" }>;
type VmBrowserCommand = Extract<DesktopBrowserCommandType, { type: "startVmBrowser" }>;
type Answer = Extract<DesktopBrowserEventType, { requestId: string }>;
type Drawn = Extract<Answer, { type: "pageDrawn" }>;
type Measured = Extract<Answer, { type: "pageMeasured" }>;
export type VmBrowserAnswer = Extract<
  Answer,
  { type: "vmBrowserStarted" | "vmBrowserFailed" | "vmBrowserInstalling" }
>;
type Asked<Command> = Omit<Command, "type" | "requestId">;

/** Above the desktop's own limit (AgentPages.ts), whose answer says more. */
const PAGE_ANSWER_TIMEOUT = "30 seconds";
/** Above the desktop's own limits on waiting for an install and for the browser's start. */
const VM_BROWSER_ANSWER_TIMEOUT = "90 seconds";

export class DesktopPageError extends Schema.TaggedError<DesktopPageError>()("DesktopPageError", {
  reason: Schema.String,
}) {}

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopBrowserCommand));

export interface DesktopTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

const keyOf = ({ threadId, tabId }: DesktopTabKey) => `${threadId}\u0000${tabId}`;

// Playwright expects one message per macrotask, as its own transports deliver them, so promise
// callbacks settle in between.
const deliver = (connection: ConnectOverCDPTransport, message: string) =>
  Effect.callback<void>((resume) => {
    const immediate = setImmediate(() => resume(Effect.void));
    return Effect.sync(() => clearImmediate(immediate));
  }).pipe(
    Effect.andThen(decodeFrame(message)),
    Effect.flatMap((frame) => Effect.sync(() => connection.onmessage?.(frame))),
  );

export class DesktopBrowserChannel extends Context.Service<
  DesktopBrowserChannel,
  {
    readonly available: boolean;
    /** Subscribe before checking so concurrent attaches cannot be missed. */
    readonly awaitAttached: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    readonly detached: Stream.Stream<DesktopTabKey>;
    readonly attached: Stream.Stream<DesktopTabKey>;
    readonly isAttached: (key: DesktopTabKey) => Effect.Effect<boolean>;
    /** Whether a desktop window draws the tab on screen, which no streamed viewer counts. */
    readonly isShown: (key: DesktopTabKey, ifUnknown?: boolean) => boolean;
    /** Whether the desktop app itself records the tab, which it can do while the tab is hidden. */
    readonly isRecording: (key: DesktopTabKey) => boolean;
    /** Resolves true once the tab is shown, or false on timeout. */
    readonly awaitShown: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    /** A load failure the desktop saw, possibly before the server connected to the tab. */
    readonly loadFailure: (key: DesktopTabKey) => PreviewAutomationLoadError | undefined;
    /** Serves one Playwright connection; a second would see the first's sessions. */
    readonly transport: (
      key: DesktopTabKey,
    ) => Effect.Effect<ConnectOverCDPTransport, never, Scope.Scope>;
    readonly pointer: (
      key: DesktopTabKey,
      pointer: { readonly phase: "move" | "click"; readonly x: number; readonly y: number },
    ) => Effect.Effect<void>;
    readonly viewerSize: (
      key: DesktopTabKey,
      size: { readonly width: number; readonly height: number } | null,
    ) => Effect.Effect<void>;
    /** Never fails. A failed write means a broken channel; the next backend starts with no turns. */
    readonly turn: (threadId: string, active: boolean) => Effect.Effect<void>;
    /** Draws an agent's HTML page in the desktop app's own sandboxed Chromium. */
    readonly drawPage: (
      page: Asked<Extract<PageCommand, { type: "drawPage" }>>,
    ) => Effect.Effect<Omit<Drawn, "type" | "requestId">, DesktopPageError>;
    readonly measurePage: (
      page: Asked<Extract<PageCommand, { type: "measurePage" }>>,
    ) => Effect.Effect<Pick<Measured, "heights" | "text">, DesktopPageError>;
    /** Asks the desktop for a sandboxed browser, which connects to `cdpPort` before it answers. */
    readonly startVmBrowser: (
      browser: Omit<VmBrowserCommand, "type">,
    ) => Effect.Effect<VmBrowserAnswer, DesktopPageError>;
  }
>()("t3/preview/DesktopBrowserChannel") {}

export const makeFromInput = Effect.fn("DesktopBrowserChannel.makeFromInput")(function* <E = never>(
  input: Stream.Stream<Uint8Array, Error>,
  writeLine: (line: string) => Effect.Effect<void, E>,
) {
  const changes = yield* PubSub.unbounded<{ key: DesktopTabKey; attached: boolean }>();
  const attachedTabs = new Set<string>();
  // Missing reports protect desktop tabs until the renderer explicitly marks them hidden.
  const shownTabs = new Map<string, boolean>();
  const recordingTabs = new Set<string>();
  const shownReports = yield* PubSub.unbounded<string>();
  const loadFailures = new Map<string, PreviewAutomationLoadError>();
  const inbound = new Map<string, Queue.Queue<string>>();
  const asked = new Map<string, Deferred.Deferred<Answer, DesktopPageError>>();
  const writeLock = yield* Semaphore.make(1);

  const command = (message: DesktopBrowserCommandType) =>
    writeLock.withPermits(1)(
      encodeCommand(message).pipe(
        // The kernel finishes an interrupted write anyway, so freeing the lock early would let
        // the next tab's command land inside this one.
        Effect.flatMap((line) => Effect.uninterruptible(writeLine(`${line}\n`))),
        Effect.catchCause((cause) =>
          Effect.logWarning("desktop browser command failed", { cause }),
        ),
      ),
    );

  yield* input.pipe(
    // By line, since a server that died mid-line leaves its rest to the next one on this pipe.
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) => decodeEvent(line).pipe(Effect.option)),
    Stream.runForEach((decoded) => {
      if (Option.isNone(decoded)) return Effect.void;
      const event = decoded.value;
      if ("requestId" in event) {
        const waiting = asked.get(event.requestId);
        if (!waiting) return Effect.void;
        return event.type === "pageFailed"
          ? Deferred.fail(waiting, new DesktopPageError({ reason: event.reason }))
          : Deferred.succeed(waiting, event);
      }
      const key = { threadId: event.threadId, tabId: event.tabId };
      const id = keyOf(key);
      switch (event.type) {
        case "cdp": {
          const queue = inbound.get(id);
          return queue ? Queue.offer(queue, event.message).pipe(Effect.asVoid) : Effect.void;
        }
        case "attached":
          attachedTabs.add(id);
          return PubSub.publish(changes, { key, attached: true });
        case "loadFailed":
          loadFailures.set(id, {
            url: event.url.slice(0, 2048),
            code: event.code,
            description: event.description,
          });
          return Effect.void;
        case "detached": {
          attachedTabs.delete(id);
          shownTabs.delete(id);
          recordingTabs.delete(id);
          loadFailures.delete(id);
          const queue = inbound.get(id);
          return (queue ? Queue.shutdown(queue) : Effect.void).pipe(
            Effect.andThen(PubSub.publish(changes, { key, attached: false })),
          );
        }
        case "shown":
          shownTabs.set(id, event.shown);
          return event.shown ? PubSub.publish(shownReports, id) : Effect.void;
        case "recording":
          if (event.recording) recordingTabs.add(id);
          else recordingTabs.delete(id);
          return Effect.void;
      }
    }),
    Effect.catchCause((cause) => Effect.logWarning("desktop browser channel stopped", { cause })),
    Effect.ensuring(
      Effect.sync(() => {
        shownTabs.clear();
        recordingTabs.clear();
        loadFailures.clear();
      }),
    ),
    Effect.forkScoped,
  );

  const ask = Effect.fnUntraced(function* (
    question: PageCommand | VmBrowserCommand,
    duration: Duration.Input,
  ) {
    const { requestId } = question;
    const answer = yield* Deferred.make<Answer, DesktopPageError>();
    asked.set(requestId, answer);
    return yield* command(question).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(new DesktopPageError({ reason: "the desktop app did not answer" })),
      }),
      Effect.ensuring(Effect.sync(() => asked.delete(requestId))),
    );
  });
  const askForPage = (page: PageCommand) =>
    ask(page, PAGE_ANSWER_TIMEOUT).pipe(
      Effect.onError(() => command({ type: "cancelPage", requestId: page.requestId })),
    );
  const wrongAnswer = new DesktopPageError({ reason: "the desktop app gave another answer" });

  const transport = Effect.fn("DesktopBrowserChannel.transport")(function* (key: DesktopTabKey) {
    const id = keyOf(key);
    const fromDesktop = yield* Queue.unbounded<string>();
    const toDesktop = yield* Queue.unbounded<string>();
    inbound.set(id, fromDesktop);
    // A detach before this registration shut down no queue, so check again.
    if (!attachedTabs.has(id)) {
      inbound.delete(id);
      return yield* Effect.die("The desktop tab detached before the server connected.");
    }
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (inbound.get(id) === fromDesktop) inbound.delete(id);
        yield* Queue.shutdown(fromDesktop);
        yield* Queue.shutdown(toDesktop);
        yield* command({ type: "release", ...key });
      }),
    );
    // Set when the tab detached before Playwright listened for the close.
    let closeUnreported = false;
    const connection: ConnectOverCDPTransport = {
      send: (message) => {
        if (closeUnreported) setImmediate(() => connection.onclose?.());
        else Queue.offerUnsafe(toDesktop, JSON.stringify(message));
      },
      close: () => void Queue.shutdownUnsafe(fromDesktop),
    };
    yield* Stream.fromQueue(toDesktop).pipe(
      Stream.runForEach((message) => command({ type: "cdp", ...key, message })),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(fromDesktop).pipe(
      Stream.runForEach((message) => deliver(connection, message)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("desktop browser connection failed", { cause }),
      ),
      // A detach shuts the queue down. Playwright's pending commands then fail instead of
      // waiting forever for the tab to answer.
      Effect.ensuring(
        Effect.sync(() => {
          closeUnreported = connection.onclose === undefined;
          connection.onclose?.();
        }),
      ),
      Effect.forkScoped,
    );
    return connection;
  });

  const isShown = (key: DesktopTabKey, ifUnknown = true) => shownTabs.get(keyOf(key)) ?? ifUnknown;

  return DesktopBrowserChannel.of({
    available: true,
    awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          if (attachedTabs.has(keyOf(key))) return true;
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.attached && keyOf(change.key) === keyOf(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOption(timeout),
            Effect.map((result) => Option.getOrElse(result, () => false)),
          );
        }),
      );
    }),
    detached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => !change.attached),
      Stream.map((change) => change.key),
    ),
    attached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.attached),
      Stream.map((change) => change.key),
    ),
    isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function (key) {
      return Effect.sync(() => attachedTabs.has(keyOf(key)));
    }),
    isShown,
    isRecording: (key) => recordingTabs.has(keyOf(key)),
    awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(shownReports);
          if (isShown(key, false)) return true;
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((id) => id === keyOf(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOption(timeout),
            Effect.map((result) => Option.getOrElse(result, () => false)),
          );
        }),
      );
    }),
    loadFailure: (key) => loadFailures.get(keyOf(key)),
    transport,
    turn: Effect.fn("DesktopBrowserChannel.turn")(function (threadId, active) {
      return command({ type: "turn", threadId, active });
    }),
    pointer: Effect.fn("DesktopBrowserChannel.pointer")(function (key, pointer) {
      return command({ type: "pointer", ...key, ...pointer });
    }),
    viewerSize: Effect.fn("DesktopBrowserChannel.viewerSize")(function (key, size) {
      return command({ type: "viewerSize", ...key, size });
    }),
    drawPage: Effect.fn("DesktopBrowserChannel.drawPage")(function* (page) {
      const requestId = NodeCrypto.randomUUID();
      const answer = yield* askForPage({ type: "drawPage", requestId, ...page });
      if (answer.type !== "pageDrawn") return yield* wrongAnswer;
      const { png, contentHeight, capturedHeight, consoleMessages } = answer;
      return { png, contentHeight, capturedHeight, consoleMessages };
    }),
    measurePage: Effect.fn("DesktopBrowserChannel.measurePage")(function* (page) {
      const requestId = NodeCrypto.randomUUID();
      const answer = yield* askForPage({ type: "measurePage", requestId, ...page });
      if (answer.type !== "pageMeasured") return yield* wrongAnswer;
      return { heights: answer.heights, text: answer.text };
    }),
    startVmBrowser: Effect.fn("DesktopBrowserChannel.startVmBrowser")(function* (browser) {
      const answer = yield* ask({ type: "startVmBrowser", ...browser }, VM_BROWSER_ANSWER_TIMEOUT);
      switch (answer.type) {
        case "vmBrowserStarted":
        case "vmBrowserFailed":
        case "vmBrowserInstalling":
          return answer;
        default:
          return yield* wrongAnswer;
      }
    }),
  });
});

const NO_DESKTOP = "no desktop app is attached to this server";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopBrowserFd;
  const controlFd = config.desktopBrowserControlFd;

  if (inputFd === undefined || controlFd === undefined) {
    return DesktopBrowserChannel.of({
      available: false,
      awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function () {
        return Effect.succeed(false);
      }),
      detached: Stream.empty,
      attached: Stream.empty,
      isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function () {
        return Effect.succeed(false);
      }),
      transport: Effect.fn("DesktopBrowserChannel.transport")(function () {
        return Effect.die("No desktop app is attached to this server.");
      }),
      turn: Effect.fn("DesktopBrowserChannel.turn")(function () {
        return Effect.void;
      }),
      pointer: Effect.fn("DesktopBrowserChannel.pointer")(function () {
        return Effect.void;
      }),
      viewerSize: Effect.fn("DesktopBrowserChannel.viewerSize")(function () {
        return Effect.void;
      }),
      isShown: () => false,
      isRecording: () => false,
      awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function () {
        return Effect.succeed(false);
      }),
      loadFailure: () => undefined,
      drawPage: Effect.fn("DesktopBrowserChannel.drawPage")(function () {
        return Effect.fail(new DesktopPageError({ reason: NO_DESKTOP }));
      }),
      measurePage: Effect.fn("DesktopBrowserChannel.measurePage")(function () {
        return Effect.fail(new DesktopPageError({ reason: NO_DESKTOP }));
      }),
      startVmBrowser: Effect.fn("DesktopBrowserChannel.startVmBrowser")(function () {
        return Effect.fail(new DesktopPageError({ reason: NO_DESKTOP }));
      }),
    });
  }

  // Use cancellable socket reads; filesystem pipe reads keep Node alive after scope shutdown.
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: inputFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  yield* endCutLine(controlFd);
  return yield* makeFromInput(
    NodeStream.fromReadable<Uint8Array, Error>({
      evaluate: () => readable,
      closeOnDone: true,
      onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (line) => writeAllToFileDescriptor(controlFd, Buffer.from(line)),
  );
});

export const layer = Layer.effect(DesktopBrowserChannel, make);
