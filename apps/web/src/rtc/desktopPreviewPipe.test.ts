import type { DesktopPreviewPipeMessage } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import { type PipeSocket, type PipeWindowPort, servePreviewPipe } from "./desktopPreviewPipe";

const WINDOW = 1024 * 1024;

const fakePort = () => {
  const sent: Array<DesktopPreviewPipeMessage> = [];
  let closed = false;
  const port: PipeWindowPort = {
    postMessage: (message) => sent.push(message),
    onmessage: null,
    start: () => undefined,
    close: () => {
      closed = true;
    },
  };
  const fromMain = (message: DesktopPreviewPipeMessage) =>
    port.onmessage?.(new MessageEvent("message", { data: message }));
  return { port, sent, fromMain, isClosed: () => closed };
};

class FakeSocket extends EventTarget implements PipeSocket {
  binaryType: BinaryType = "blob";
  bufferedAmountLowThreshold = 0;
  bufferedAmount = 0;
  paused = false;
  refusal: { readonly headers: Headers } | undefined;
  readonly sent: Array<Array<number>> = [];
  closedWith: number | undefined;
  send(data: Uint8Array) {
    this.sent.push([...data]);
  }
  close(code?: number) {
    this.closedWith ??= code;
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  emit(type: string, data?: unknown) {
    const event = new Event(type);
    if (data !== undefined) Object.defineProperty(event, "data", { value: data });
    this.dispatchEvent(event);
  }
}

describe("servePreviewPipe", () => {
  it("ends at once when the environment has no channel", () => {
    const main = fakePort();
    servePreviewPipe(main.port, null);
    expect(main.sent).toEqual([{ type: "end" }]);
    expect(main.isClosed()).toBe(true);
  });

  it("pipes bytes both ways and holds each side to its window", () => {
    const main = fakePort();
    const socket = new FakeSocket();
    servePreviewPipe(main.port, socket);
    expect(socket.binaryType).toBe("arraybuffer");
    socket.emit("open");
    expect(main.sent).toEqual([{ type: "open" }]);

    socket.emit("message", new Uint8Array(WINDOW).buffer);
    expect(main.sent.at(-1)).toMatchObject({ type: "data" });
    expect(socket.paused).toBe(true);
    main.fromMain({ type: "ack", bytes: WINDOW });
    expect(socket.paused).toBe(false);

    main.fromMain({ type: "data", chunk: Uint8Array.of(1, 2, 3) });
    expect(socket.sent).toEqual([[1, 2, 3]]);
    expect(main.sent.at(-1)).toEqual({ type: "ack", bytes: 3 });
    // The channel is backed up: main waits for the ack until it drains.
    socket.bufferedAmount = WINDOW;
    main.fromMain({ type: "data", chunk: Uint8Array.of(4) });
    expect(main.sent.at(-1)).toEqual({ type: "ack", bytes: 3 });
    socket.bufferedAmount = 0;
    socket.emit("bufferedamountlow");
    expect(main.sent.at(-1)).toEqual({ type: "ack", bytes: 1 });

    main.fromMain({ type: "end" });
    expect(socket.closedWith).toBe(1000);
    expect(main.sent.at(-1)).toEqual({ type: "end" });
    expect(main.isClosed()).toBe(true);
  });

  it("reports a refused port and passes the environment's close on", () => {
    const refused = fakePort();
    const refusedSocket = new FakeSocket();
    servePreviewPipe(refused.port, refusedSocket);
    refusedSocket.refusal = { headers: new Headers({ "x-t3-tunnel-port-refused": "1" }) };
    refusedSocket.emit("close");
    expect(refused.sent).toEqual([{ type: "refused" }, { type: "end" }]);
    expect(refused.isClosed()).toBe(true);

    const main = fakePort();
    const socket = new FakeSocket();
    servePreviewPipe(main.port, socket);
    socket.emit("open");
    socket.emit("close");
    expect(main.sent).toEqual([{ type: "open" }, { type: "end" }]);
    expect(main.isClosed()).toBe(true);
  });
});
