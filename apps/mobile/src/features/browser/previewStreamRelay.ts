import type {
  PreviewStreamSocketEvent,
  PreviewStreamSocketMessage,
} from "./preview-stream-document";

const CHUNK_BYTES = 0x8000;

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(offset, offset + CHUNK_BYTES) as unknown as number[],
    );
  }
  return btoa(binary);
};

/**
 * On an RTC route React Native holds the channel, so the viewer in the WebView opens its sockets
 * here. Its answer to each frame comes back the same way, so the server waits for the whole path.
 */
export function createPreviewStreamRelay(
  open: (path: string) => WebSocket,
  deliver: (id: number, event: PreviewStreamSocketEvent) => void,
) {
  const sockets = new Map<number, WebSocket>();
  const refuse = (id: number) => deliver(id, { type: "close", code: 1006, reason: "" });
  const connect = (id: number, path: string) => {
    if (!path.startsWith("/ws?")) return refuse(id);
    let socket: WebSocket;
    try {
      socket = open(path);
    } catch {
      return refuse(id);
    }
    socket.binaryType = "arraybuffer";
    sockets.set(id, socket);
    const report = (event: PreviewStreamSocketEvent) => {
      if (sockets.get(id) === socket) deliver(id, event);
    };
    socket.addEventListener("open", () => report({ type: "open" }));
    socket.addEventListener("message", ({ data }) =>
      report(
        typeof data === "string"
          ? { type: "text", data }
          : { type: "binary", data: base64(new Uint8Array(data as ArrayBuffer)) },
      ),
    );
    socket.addEventListener("close", ({ code, reason }) => {
      report({ type: "close", code: code ?? 1006, reason: reason ?? "" });
      sockets.delete(id);
    });
  };
  return {
    receive: (message: PreviewStreamSocketMessage) => {
      if (message.action === "open") return connect(message.id, message.path);
      const socket = sockets.get(message.id);
      if (message.action === "close") socket?.close();
      else if (socket?.readyState === 1) socket.send(message.data);
    },
    stop: () => {
      const open = [...sockets.values()];
      sockets.clear();
      for (const socket of open) socket.close();
    },
  };
}
