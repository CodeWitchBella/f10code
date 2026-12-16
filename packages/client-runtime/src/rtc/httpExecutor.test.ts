import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  decodeFrame,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeResponse,
  type HttpChannelFrame,
  INITIAL_CREDIT,
  MAX_DATA_BYTES,
  SEND_WINDOW_BYTES,
} from "@t3tools/shared/rtc/httpChannelFrames";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeRtcHttpExecutor } from "./httpExecutor.ts";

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

describe("makeRtcHttpExecutor", () => {
  it("grants response credit only as the body is read, and errors a short body", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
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

    const total = INITIAL_CREDIT + MAX_DATA_BYTES;
    server.deliver(encodeResponse(1, { s: 206, h: [["content-length", String(total)]] }));
    const response = await pending;
    expect(response.status).toBe(206);
    for (let sent = 0; sent < INITIAL_CREDIT; sent += MAX_DATA_BYTES) {
      server.deliver(encodeData(1, bytes(MAX_DATA_BYTES)));
    }
    // Nothing read yet: the server must wait, however long the reader pauses.
    expect(server.ofType("credit")).toEqual([]);

    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    expect(server.ofType("credit")).toEqual([
      { type: "credit", stream: 1, bytes: INITIAL_CREDIT / 2 },
    ]);
    await reader.read();
    await reader.read();
    // The last 64 KiB of the promised length never comes.
    server.deliver(encodeEnd(1));
    await expect(reader.read()).rejects.toThrow("ended after 262144 of 327680 bytes");
  });

  it("sends bodies round-robin within credit and the channel's window", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    server.channel.bufferedAmount = SEND_WINDOW_BYTES;
    const upload = (length: number) =>
      executor.request({ method: "POST", path: "/api/attachments/upload/x", body: bytes(length) });
    void upload(INITIAL_CREDIT * 2);
    void upload(MAX_DATA_BYTES * 2);
    // Both bodies' first reads (a few microtasks) settle while the window is full.
    await settled();
    expect(server.ofType("data")).toEqual([]);

    server.drain();
    await vi.waitFor(() => expect(server.ofType("data").length).toBe(4));
    expect(server.ofType("data").map((frame) => frame.stream)).toEqual([1, 2, 1, 2]);
    server.drain();
    await vi.waitFor(() => expect(server.ofType("data").length).toBe(6));
    expect(server.ofType("end").map((frame) => frame.stream)).toEqual([2]);

    // Stream 1 spent its initial credit; more arrives.
    server.drain();
    expect(server.ofType("data").length).toBe(6);
    server.deliver(encodeCredit(1, INITIAL_CREDIT));
    await vi.waitFor(() => expect(server.ofType("data").length).toBe(10));
    expect(server.ofType("end").map((frame) => frame.stream)).toEqual([2, 1]);
  });

  it("stops uploading once the server answers, and resets an aborted request", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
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

  it("fails every open request when the channel closes", async () => {
    const server = fakeChannel();
    const executor = makeRtcHttpExecutor(server.channel);
    const pending = executor.request({ method: "GET", path: "/a" });
    server.channel.close();
    await expect(pending).rejects.toThrow("the channel closed");
    await expect(executor.request({ method: "GET", path: "/b" })).rejects.toThrow("closed");
  });
});
