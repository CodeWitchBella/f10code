import { assert, describe, it } from "@effect/vitest";

import { type DataChannelLike, DataChannelWebSocket } from "./dataChannelSocket.ts";

class FakeChannel extends EventTarget implements DataChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: Array<string> = [];
  peer: FakeChannel | undefined;
  send(data: string) {
    this.sent.push(data);
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: data });
    this.peer?.dispatchEvent(event);
  }
  close() {
    this.readyState = "closed";
  }
  override addEventListener(type: string, listener: (event: unknown) => void) {
    super.addEventListener(type, listener);
  }
}

describe("DataChannelWebSocket", () => {
  it("splits large frames into parts and joins them, keeping surrogate pairs whole", () => {
    const [a, b] = [new FakeChannel(), new FakeChannel()];
    a.peer = b;
    const sender = new DataChannelWebSocket(a);
    const receiver = new DataChannelWebSocket(b);
    const received: Array<string> = [];
    receiver.addEventListener("message", (event) => received.push((event as MessageEvent).data));

    // The 16,384th character is the first half of 😀, so the cut must move back one.
    const frame = `${"x".repeat(16 * 1024 - 1)}😀${"y".repeat(20_000)}`;
    sender.send(frame);
    sender.send("{}");

    assert.deepStrictEqual(received, [frame, "{}"]);
    assert.lengthOf(a.sent, 4);
    assert.isTrue(a.sent[1]!.startsWith("\u001f😀"));
  });

  it("holds frames above 1 MiB buffered and resumes on bufferedamountlow", () => {
    const channel = new FakeChannel();
    const socket = new DataChannelWebSocket(channel);
    assert.strictEqual(channel.bufferedAmountLowThreshold, 256 * 1024);

    channel.bufferedAmount = 1024 * 1024;
    socket.send("first");
    socket.send("second");
    assert.deepStrictEqual(channel.sent, []);
    assert.strictEqual(socket.bufferedAmount, 1024 * 1024 + "firstsecond".length);

    channel.bufferedAmount = 200 * 1024;
    channel.dispatchEvent(new Event("bufferedamountlow"));
    assert.deepStrictEqual(channel.sent, ["first", "second"]);
  });

  it("closes over its queue limit, not while the peer takes what it sends", () => {
    const channel = new FakeChannel();
    const socket = new DataChannelWebSocket(channel, { maxQueuedChars: 10 });
    for (let index = 0; index < 5; index++) socket.send("12345678");
    assert.lengthOf(channel.sent, 5);

    channel.bufferedAmount = 1024 * 1024;
    socket.send("12345678");
    assert.strictEqual(channel.readyState, "open");
    socket.send("123");
    assert.strictEqual(channel.readyState, "closed");
    assert.propertyVal(socket.failure, "reason", "queue_full");
    assert.strictEqual(socket.bufferedAmount, 1024 * 1024);
  });

  it("keeps frames that arrive before anyone listens, in order", async () => {
    const [a, b] = [new FakeChannel(), new FakeChannel()];
    a.peer = b;
    const sender = new DataChannelWebSocket(a);
    const receiver = new DataChannelWebSocket(b);
    sender.send("first");
    sender.send("second");

    const received: Array<string> = [];
    receiver.addEventListener("message", (event) => received.push((event as MessageEvent).data));
    sender.send("third");
    await Promise.resolve();

    assert.deepStrictEqual(received, ["first", "second", "third"]);
  });
});
