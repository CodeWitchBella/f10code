import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  decodeFrame,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeResponse,
  encodeWsClose,
  encodeWsData,
  decodeWsClose,
  type HttpChannelFrame,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  SEND_WINDOW_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeRtcHttpExecutor, SOCKET_POOL_SIZES } from "./httpExecutor.ts";
import { makeStreamResponse } from "./streamResponse.ts";

/** The server's end: what the client sent, decoded, and a way to answer. */
const fakeChannel = () => {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const sent: Array<HttpChannelFrame> = [];
  const channel: DataChannelLike & { bufferedAmount: number; readyState: string } = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: (data) => {
      const frame = decodeFrame(data as Uint8Array);
      if (frame === undefined) throw new Error("client sent a malformed frame");
      sent.push(frame);
      channel.bufferedAmount += (data as Uint8Array).byteLength;
    },
    close: () => {
      channel.readyState = "closed";
      emit("close", {});
    },
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  const deliver = (bytes: Uint8Array) => emit("message", { data: bytes.slice().buffer });
  /** SCTP took everything buffered. */
  const drain = () => {
    channel.bufferedAmount = 0;
    emit("bufferedamountlow", {});
  };
  const ofType = <T extends HttpChannelFrame["type"]>(type: T) =>
    sent.filter((frame): frame is Extract<HttpChannelFrame, { type: T }> => frame.type === type);
  return { channel, sent, deliver, drain, ofType };
};

const settled = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

const bytes = (length: number) => new Uint8Array(length).fill(7);
/** Divides the credit window evenly, unlike MAX_DATA_BYTES. */
const CHUNK = INITIAL_CREDIT / 8;

describe.each([
  { response: "the platform's Response", makeResponse: undefined },
  { response: "the React Native stream Response", makeResponse: makeStreamResponse },
])("makeRtcHttpExecutor with $response", ({ makeResponse }) => {
  it("grants response credit only as the body is read, and errors a short body", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel, { makeResponse });
    const pending = executor.request({
      method: "GET",
      path: "/api/assets/t/v.webm",
      headers: [["Range", "bytes=0-"]],
    });
    expect(server.sent.map((frame) => frame.type)).toEqual(["req", "end"]);
    expect(server.ofType("req")[0]!.head).toEqual({
      m: "GET",
      p: "/api/assets/t/v.webm",
      h: [["range", "bytes=0-"]],
    });

    const total = INITIAL_CREDIT + 2 * CHUNK;
    server.deliver(encodeResponse(1, { s: 206, h: [["content-length", String(total)]] }));
    const response = await pending;
    expect(response.status).toBe(206);
    for (let sent = 0; sent < INITIAL_CREDIT; sent += CHUNK) {
      server.deliver(encodeData(1, bytes(CHUNK)));
    }
    // Nothing read yet: the server must wait, however long the reader pauses.
    expect(server.ofType("credit")).toEqual([]);

    const reader = response.body!.getReader();
    for (let read = 0; read < 4; read += 1) await reader.read();
    expect(server.ofType("credit")).toEqual([
      { type: "credit", stream: 1, bytes: INITIAL_CREDIT / 2 },
    ]);
    for (let read = 0; read < 4; read += 1) await reader.read();
    // The last 64 KiB of the promised length never comes.
    server.deliver(encodeEnd(1));
    await expect(reader.read()).rejects.toThrow("ended after 262144 of 327680 bytes");
  });

  it("sends bodies round-robin within credit and the channel's window", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel, { makeResponse });
    server.channel.bufferedAmount = SEND_WINDOW_BYTES;
    const upload = (length: number) =>
      executor.request({ method: "POST", path: "/api/attachments/upload/x", body: bytes(length) });
    void upload(INITIAL_CREDIT * 2);
    void upload(MAX_DATA_BYTES * 2);
    // Both bodies' first reads (a few microtasks) settle while the window is full.
    await settled();
    expect(server.ofType("data")).toEqual([]);

    const sentOn = (stream: number) =>
      server
        .ofType("data")
        .filter((frame) => frame.stream === stream)
        .reduce((total, frame) => total + frame.data.byteLength, 0);
    server.drain();
    await vi.waitFor(() => expect(server.ofType("data").length).toBe(4));
    expect(server.ofType("data").map((frame) => frame.stream)).toEqual([1, 2, 1, 2]);
    server.drain();
    await vi.waitFor(() => expect(sentOn(1)).toBe(INITIAL_CREDIT));
    expect(server.ofType("end").map((frame) => frame.stream)).toEqual([2]);

    // Stream 1 spent its initial credit; more arrives.
    const spent = server.ofType("data").length;
    server.drain();
    expect(server.ofType("data").length).toBe(spent);
    server.deliver(encodeCredit(1, INITIAL_CREDIT));
    server.drain();
    await vi.waitFor(() => expect(sentOn(1)).toBe(INITIAL_CREDIT * 2));
    expect(server.ofType("end").map((frame) => frame.stream)).toEqual([2, 1]);
  });

  it("stops uploading once the server answers, and resets an aborted request", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel, { makeResponse });
    const answered = executor.request({
      method: "POST",
      path: "/a",
      body: bytes(INITIAL_CREDIT * 2),
    });
    await vi.waitFor(() => expect(server.ofType("data").length).toBe(4));
    server.deliver(encodeResponse(1, { s: 413, h: [["content-length", "0"]] }));
    server.deliver(encodeEnd(1));
    expect((await answered).status).toBe(413);
    expect(server.ofType("end")).toEqual([{ type: "end", stream: 1, data: new Uint8Array() }]);
    server.deliver(encodeCredit(1, INITIAL_CREDIT));
    expect(server.ofType("data").length).toBe(4);

    const controller = new AbortController();
    const aborted = executor.request({ method: "GET", path: "/b", signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toThrow();
    expect(server.ofType("reset")).toEqual([{ type: "reset", stream: 2, code: "cancel" }]);
  });

  it("keeps a slot for an urgent request while the others are taken and queued", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel, {
      makeResponse,
      maxOpenRequests: 2,
      urgentRequests: 1,
    });
    const get = (path: string, urgent = false) => {
      void executor.request({ method: "GET", path, urgent }).catch(() => undefined);
    };
    const paths = () => server.ofType("req").map((frame) => frame.head.p);
    for (const path of ["/a", "/b", "/c"]) get(path);
    get("/stream", true);
    get("/session", true);
    expect(paths()).toEqual(["/a", "/b", "/stream"]);
    const answer = (stream: number) => {
      server.deliver(encodeResponse(stream, { s: 204, h: [] }));
      server.deliver(encodeEnd(stream));
    };
    // The urgent slot goes to the next urgent request, and an ordinary one to either.
    answer(3);
    expect(paths().slice(3)).toEqual(["/session"]);
    answer(1);
    expect(paths().slice(4)).toEqual(["/c"]);
  });

  it("fails every open request when the channel closes", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel, { makeResponse });
    const pending = executor.request({ method: "GET", path: "/a" });
    server.channel.close();
    await expect(pending).rejects.toThrow("the channel closed");
    await expect(executor.request({ method: "GET", path: "/b" })).rejects.toThrow("closed");
  });
});

describe("RTC channel sockets", () => {
  const events = (socket: EventTarget) => {
    const seen: Array<string> = [];
    for (const type of ["open", "message", "error", "close"]) {
      socket.addEventListener(type, (event) => {
        const { data, code } = event as Event & { data?: unknown; code?: number };
        seen.push(
          type === "message"
            ? `message:${typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer).join(",")}`
            : type === "close"
              ? `close:${code}`
              : type,
        );
      });
    }
    return seen;
  };

  it("upgrades, reassembles messages both ways, and closes with the server's code", () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    const socket = executor.socket("/ws/voice");
    socket.binaryType = "arraybuffer";
    const seen = events(socket);
    expect(server.ofType("req")[0]!.head).toEqual({ m: "GET", p: "/ws/voice", h: [], ws: true });
    expect(() => socket.send("early")).toThrow();

    server.deliver(encodeResponse(1, { s: 101, h: [] }));
    server.deliver(encodeWsData(1, true, true, new TextEncoder().encode("hel")));
    server.deliver(encodeWsData(1, true, false, new TextEncoder().encode("lo")));
    server.deliver(encodeWsData(1, false, false, Uint8Array.of(1, 2)));
    socket.send("hi");
    socket.send(Uint8Array.of(3));
    expect(server.ofType("data").map((frame) => [...frame.data])).toEqual([
      [1, 104, 105],
      [0, 3],
    ]);

    server.deliver(encodeEnd(1, encodeWsClose(4401, "revoked")));
    expect(seen).toEqual(["open", "message:hello", "message:1,2", "close:4401"]);
    // The close handshake answers with the server's code.
    expect(decodeWsClose(server.ofType("end")[0]!.data)).toEqual({ code: 4401, reason: "" });
    expect(socket.readyState).toBe(3);
  });

  it("sends a large message within credit and grants credit only as messages are taken", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    const socket = executor.socket("/api/preview/tunnel?port=5173");
    server.deliver(encodeResponse(1, { s: 101, h: [] }));
    socket.send(bytes(INITIAL_CREDIT + 1000));
    server.drain();
    server.drain();
    server.drain();
    server.drain();
    server.drain();
    // Credit counts each DATA payload, its flags byte included.
    const sent = () => server.ofType("data").reduce((total, frame) => total + frame.data.length, 0);
    expect(sent()).toBe(INITIAL_CREDIT);
    expect(server.ofType("data").every((frame) => frame.data[0] === 2)).toBe(true);
    server.deliver(encodeCredit(1, 4096));
    const frames = server.ofType("data");
    expect(frames.reduce((total, frame) => total + frame.data.length - 1, 0)).toBe(
      INITIAL_CREDIT + 1000,
    );
    expect(frames.at(-1)!.data[0]).toBe(0);
    expect(socket.bufferedAmount).toBe(0);

    socket.pause();
    for (let index = 0; index < 8; index += 1) {
      server.deliver(encodeWsData(1, false, false, bytes(CHUNK - 1)));
    }
    expect(server.ofType("credit")).toEqual([]);
    socket.resume();
    expect(server.ofType("credit")).toEqual([{ type: "credit", stream: 1, bytes: INITIAL_CREDIT }]);
    // Past the credit it granted, the server broke the rules: the stream resets.
    socket.pause();
    for (let index = 0; index < 9; index += 1) {
      server.deliver(encodeWsData(1, false, false, bytes(CHUNK - 1)));
    }
    expect(server.ofType("reset")).toEqual([{ type: "reset", stream: 1, code: "protocol" }]);
    await settled();
    expect(socket.readyState).toBe(3);
  });

  it("reports a refused upgrade, a cancelled one, and a closed channel as 1006", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    const refused = executor.socket("/api/preview/tunnel?port=1");
    const refusedEvents = events(refused);
    server.deliver(encodeResponse(1, { s: 502, h: [["x-t3-tunnel-port-refused", "1"]] }));
    await settled();
    expect(refusedEvents).toEqual(["error", "close:1006"]);
    expect(refused.refusal?.headers.get("x-t3-tunnel-port-refused")).toBe("1");
    expect(server.ofType("reset")).toEqual([{ type: "reset", stream: 1, code: "cancel" }]);

    const cancelled = executor.socket("/ws/voice");
    const cancelledEvents = events(cancelled);
    cancelled.close();
    // Queued like a browser's, never dispatched from inside close().
    expect(cancelledEvents).toEqual([]);
    expect(cancelled.readyState).toBe(2);
    await settled();
    expect(cancelledEvents).toEqual(["error", "close:1006"]);
    expect(server.ofType("reset").at(-1)).toEqual({ type: "reset", stream: 2, code: "cancel" });

    const open = executor.socket("/ws/voice");
    const openEvents = events(open);
    server.deliver(encodeResponse(3, { s: 101, h: [] }));
    expect(() => open.close(1001)).toThrow(expect.objectContaining({ name: "InvalidAccessError" }));
    open.close(1000);
    expect(server.ofType("end").at(-1)).toEqual({
      type: "end",
      stream: 3,
      data: encodeWsClose(1000),
    });
    const lost = executor.socket("/ws/voice");
    const lostEvents = events(lost);
    server.channel.close();
    await settled();
    expect(openEvents).toEqual(["open", "error", "close:1006"]);
    expect(lostEvents).toEqual(["error", "close:1006"]);
  });

  it("resets a socket whose upgrade or close handshake goes unanswered", async () => {
    vi.useFakeTimers();
    try {
      const server = fakeChannel();
      const executor = makeRtcHttpExecutor(server.channel);
      const neverUpgraded = executor.socket("/ws/voice");
      const closing = executor.socket("/ws/voice");
      const closingEvents = events(closing);
      server.deliver(encodeResponse(2, { s: 101, h: [] }));
      closing.close(1000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(server.ofType("reset")).toEqual([
        { type: "reset", stream: 1, code: "cancel" },
        { type: "reset", stream: 2, code: "cancel" },
      ]);
      expect(neverUpgraded.readyState).toBe(3);
      expect(closingEvents).toEqual(["open", "error", "close:1006"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps preview-tunnel pipes to their own pool, so they can't starve the app's sockets", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    const pipes = Array.from({ length: SOCKET_POOL_SIZES.pipe }, () =>
      executor.socket("/api/preview/tunnel?port=5173", undefined, "pipe"),
    );
    const overCap = executor.socket("/api/preview/tunnel?port=5173", undefined, "pipe");
    const voice = executor.socket("/ws/voice");
    await settled();
    expect(overCap.readyState).toBe(3);
    expect(voice.readyState).toBe(0);
    expect(server.ofType("req").at(-1)!.head.p).toBe("/ws/voice");
    // A pipe that ends frees its slot.
    pipes[0]!.close();
    await settled();
    expect(executor.socket("/api/preview/tunnel?port=5173", undefined, "pipe").readyState).toBe(0);
    await settled();
    expect(server.ofType("req")).toHaveLength(SOCKET_POOL_SIZES.pipe + 2);
  });
});
