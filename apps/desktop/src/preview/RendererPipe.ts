// A preview tunnel connection carried by the app window over its RTC channel: main can't reach an
// RTC environment itself, so it hands the window a MessagePort per connection and pipes bytes
// through it, with a bounded window of unacknowledged bytes each way (DesktopPreviewPipeMessage).
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewPipeMessage, DesktopPreviewPipeRequest } from "@t3tools/contracts/ipc";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";

/** Unacknowledged bytes in flight each way, like the socket buffers of a direct tunnel. */
export const PIPE_WINDOW_BYTES = 1024 * 1024;
/** A port posted while the window reloads is never answered, and nothing reports it lost. */
const OPEN_TIMEOUT = "30 seconds";

/** The `MessagePortMain` surface used here. */
export interface PipePort {
  postMessage(message: DesktopPreviewPipeMessage): void;
  on(event: "message", listener: (event: { readonly data: unknown }) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  start(): void;
  close(): void;
}

export interface PipeHost {
  /** A new channel: `local` stays here, `remote` goes to the window. */
  readonly channel: () => { readonly local: PipePort; readonly remote: unknown };
  /** Posts the request and the remote port to the window; false when there is no window. */
  readonly post: (request: DesktopPreviewPipeRequest, remote: unknown) => boolean;
}

const closed = (code = 1006) =>
  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code }) });

const writeFailed = () =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause: "pipe closed" }) });

/**
 * Opens one pipe; fails when the window is gone, refuses, or the environment's tunnel doesn't
 * open. The pipe ends with the scope.
 */
export const dialRendererPipe = Effect.fn("LoopbackTunnel.dialRendererPipe")(function* (
  host: PipeHost,
  environmentId: EnvironmentId,
  remotePort: number,
  onPortRefused?: () => void,
) {
  const { local: port, remote } = host.channel();
  const inbound: Array<Uint8Array> = [];
  let ended = false;
  let opened = false;
  let unacked = 0;
  let onOpen: ((ok: boolean) => void) | undefined;
  let wakeReader: (() => void) | undefined;
  let wakeWriter: (() => void) | undefined;
  const wake = () => {
    const reader = wakeReader;
    const writer = wakeWriter;
    wakeReader = undefined;
    wakeWriter = undefined;
    reader?.();
    writer?.();
  };
  const end = () => {
    if (ended) return;
    ended = true;
    onOpen?.(false);
    wake();
  };
  port.on("message", ({ data }) => {
    const message = data as DesktopPreviewPipeMessage | null;
    switch (message?.type) {
      case "open":
        opened = true;
        return onOpen?.(true);
      case "refused":
        return onPortRefused?.();
      case "data":
        if (!opened || ended) return;
        inbound.push(new Uint8Array(message.chunk));
        return wake();
      case "ack":
        unacked -= message.bytes;
        return wake();
      case "end":
        return end();
    }
  });
  port.on("close", end);
  port.start();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (!ended) port.postMessage({ type: "end" });
      ended = true;
      port.close();
    }),
  );
  if (!host.post({ environmentId, port: remotePort }, remote)) end();
  const ok = yield* Effect.callback<boolean>((resume) => {
    if (opened || ended) return resume(Effect.succeed(opened && !ended));
    onOpen = (value) => {
      onOpen = undefined;
      resume(Effect.succeed(value));
    };
  }).pipe(Effect.timeoutOption(OPEN_TIMEOUT), Effect.map(Option.getOrElse(() => false)));
  if (!ok) return yield* closed();

  const pull: Effect.Effect<
    Arr.NonEmptyReadonlyArray<Uint8Array>,
    Socket.SocketError
  > = Effect.callback((resume) => {
    const take = () => {
      if (inbound.length > 0) {
        const chunks = inbound.splice(0) as unknown as Arr.NonEmptyReadonlyArray<Uint8Array>;
        const bytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
        if (!ended) port.postMessage({ type: "ack", bytes });
        return resume(Effect.succeed(chunks));
      }
      if (ended) return resume(Effect.fail(closed(1000)));
      wakeReader = take;
    };
    take();
  });

  const writeAll = (chunks: Arr.NonEmptyReadonlyArray<Uint8Array>) =>
    Effect.callback<void, Socket.SocketError>((resume) => {
      const send = () => {
        if (ended) return resume(Effect.fail(writeFailed()));
        if (unacked >= PIPE_WINDOW_BYTES) {
          wakeWriter = send;
          return;
        }
        for (const chunk of chunks) {
          // Structured clone copies the bytes; a transfer list would arrive as null.
          port.postMessage({ type: "data", chunk });
          unacked += chunk.byteLength;
        }
        resume(Effect.void);
      };
      send();
    });

  return {
    pull,
    writer: { write: (chunk: Uint8Array) => writeAll([chunk]), writeAll },
  };
});
