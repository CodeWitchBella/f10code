// The app window's end of a desktop preview tunnel connection over an RTC route
// (apps/desktop/src/preview/RendererPipe.ts): main hands over a port per SOCKS connection, and the
// window opens `/api/preview/tunnel?port=` on the environment's channel and pipes bytes both ways.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewPipeMessage, DesktopPreviewPipeRequest } from "@t3tools/contracts/ipc";
import { DESKTOP_PREVIEW_PIPE_MESSAGE } from "@t3tools/shared/devProxy";

/** Unacknowledged bytes in flight to main; matches main's PIPE_WINDOW_BYTES. */
const WINDOW_BYTES = 1024 * 1024;
const PORT_REFUSED_HEADER = "x-t3-tunnel-port-refused";

/** The parts of `MessagePort` the pipe uses. */
export interface PipeWindowPort {
  postMessage(message: DesktopPreviewPipeMessage): void;
  onmessage: ((event: MessageEvent) => void) | null;
  start(): void;
  close(): void;
}

/** The channel socket surface the pipe uses (RtcChannelSocket). */
export interface PipeSocket {
  binaryType: BinaryType;
  bufferedAmountLowThreshold: number;
  readonly bufferedAmount: number;
  readonly refusal?: { readonly headers: Headers } | undefined;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  pause(): void;
  resume(): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

/** Pipes one connection; `socket` is null when the environment has no usable channel. */
export function servePreviewPipe(port: PipeWindowPort, socket: PipeSocket | null) {
  if (socket === null) {
    port.postMessage({ type: "end" });
    port.close();
    return;
  }
  let ended = false;
  let opened = false;
  let unacked = 0;
  let owedAck = 0;
  const end = () => {
    if (ended) return;
    ended = true;
    port.postMessage({ type: "end" });
    port.close();
    socket.close(1000);
  };
  socket.binaryType = "arraybuffer";
  socket.bufferedAmountLowThreshold = WINDOW_BYTES / 4;
  socket.addEventListener("open", () => {
    opened = true;
    if (!ended) port.postMessage({ type: "open" });
  });
  socket.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data;
    if (ended || !(data instanceof ArrayBuffer)) return;
    port.postMessage({ type: "data", chunk: new Uint8Array(data) });
    unacked += data.byteLength;
    if (unacked >= WINDOW_BYTES) socket.pause();
  });
  socket.addEventListener("bufferedamountlow", () => {
    if (ended || owedAck === 0) return;
    port.postMessage({ type: "ack", bytes: owedAck });
    owedAck = 0;
  });
  socket.addEventListener("close", () => {
    if (!opened && !ended && socket.refusal?.headers.has(PORT_REFUSED_HEADER)) {
      port.postMessage({ type: "refused" });
    }
    end();
  });
  port.onmessage = (event) => {
    const message = event.data as DesktopPreviewPipeMessage | null;
    if (ended) return;
    switch (message?.type) {
      case "data": {
        socket.send(message.chunk);
        // Acknowledged once the channel takes it, so a slow environment holds main's reads back.
        if (socket.bufferedAmount <= socket.bufferedAmountLowThreshold) {
          port.postMessage({ type: "ack", bytes: message.chunk.byteLength + owedAck });
          owedAck = 0;
        } else {
          owedAck += message.chunk.byteLength;
        }
        return;
      }
      case "ack":
        unacked -= message.bytes;
        if (unacked < WINDOW_BYTES / 2) socket.resume();
        return;
      case "end":
        return end();
    }
  };
  port.start();
}

const isPipeRequest = (value: unknown): value is DesktopPreviewPipeRequest =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { environmentId?: unknown }).environmentId === "string" &&
  Number.isInteger((value as { port?: unknown }).port) &&
  (value as { port: number }).port > 0 &&
  (value as { port: number }).port < 65536;

/**
 * Serves main's pipes until the returned function runs (desktop only). `openSocket` opens the
 * environment's tunnel route on its channel, or answers null when it has none.
 */
export function listenForPreviewPipes(
  openSocket: (environmentId: EnvironmentId, remotePort: number) => PipeSocket | null,
): () => void {
  const onMessage = (event: MessageEvent) => {
    const port = event.ports[0];
    if (event.source !== window || event.origin !== window.location.origin) return;
    const request = (event.data as Record<string, unknown> | null)?.[DESKTOP_PREVIEW_PIPE_MESSAGE];
    if (port === undefined || request === undefined) return;
    if (!isPipeRequest(request)) return port.close();
    servePreviewPipe(port, openSocket(request.environmentId, request.port));
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}
