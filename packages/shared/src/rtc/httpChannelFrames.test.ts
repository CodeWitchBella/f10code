import { assert, describe, it } from "@effect/vitest";

import {
  decodeFrame,
  decodeWsClose,
  encodeCredit,
  encodeData,
  encodeEnd,
  encodeRequest,
  encodeReset,
  encodeResponse,
  encodeWsClose,
  encodeWsData,
  MAX_DATA_BYTES,
  MAX_REQUEST_HEAD_BYTES,
} from "./httpChannelFrames.ts";

describe("httpChannelFrames", () => {
  it("round-trips every frame type", () => {
    const head = { m: "GET", p: "/api/assets/x?y=1", h: [["range", "bytes=0-9"]] as const };
    assert.deepStrictEqual(decodeFrame(encodeRequest(7, { ...head, ws: true })), {
      type: "req",
      stream: 7,
      head: { m: "GET", p: "/api/assets/x?y=1", h: [["range", "bytes=0-9"]], ws: true },
    });
    assert.deepStrictEqual(decodeFrame(encodeResponse(7, { s: 206, h: [["a", "b"]] })), {
      type: "res",
      stream: 7,
      head: { s: 206, h: [["a", "b"]] },
    });
    const body = new Uint8Array(MAX_DATA_BYTES).fill(9);
    // A full DATA frame fits a peer's default 64 KiB SCTP max-message-size.
    assert.strictEqual(encodeData(1, body).byteLength, 64 * 1024);
    const data = decodeFrame(encodeData(0xffffffff, body));
    assert.strictEqual(data?.type, "data");
    assert.strictEqual(data?.stream, 0xffffffff);
    assert.deepStrictEqual(data?.type === "data" ? data.data : undefined, body);
    assert.deepStrictEqual(decodeFrame(encodeCredit(3, 0xffffffff)), {
      type: "credit",
      stream: 3,
      bytes: 0xffffffff,
    });
    assert.deepStrictEqual(decodeFrame(encodeReset(3, "too_large")), {
      type: "reset",
      stream: 3,
      code: "too_large",
    });
    const end = decodeFrame(encodeEnd(3, encodeWsClose(4001, "tab closed")));
    assert.deepStrictEqual(end?.type === "end" ? decodeWsClose(end.data) : undefined, {
      code: 4001,
      reason: "tab closed",
    });
    const ws = encodeWsData(3, true, true, new TextEncoder().encode("hi"));
    assert.deepStrictEqual([...ws.subarray(5)], [3, 104, 105]);
  });

  it("cuts a WebSocket close reason on a character boundary", () => {
    const close = decodeWsClose(encodeWsClose(1000, "é".repeat(100)));
    assert.strictEqual(close?.reason, "é".repeat(61));
  });

  it("refuses malformed frames", () => {
    const bad = (bytes: ArrayLike<number>) =>
      assert.isUndefined(decodeFrame(Uint8Array.from(bytes)), String(Array.from(bytes)));
    bad([]);
    bad([2, 0, 0, 0]);
    bad([2, 0, 0, 0, 0]); // stream 0
    bad([9, 0, 0, 0, 1]); // unknown type
    bad([5, 0, 0, 0, 1, 0, 0]); // short credit
    bad([6, 0, 0, 0, 1, 7]); // unknown reset code
    bad([6, 0, 0, 0, 1]);
    bad([1, 0, 0, 0, 1, 0xff]); // not UTF-8
    const text = (type: number, json: string) => [
      type,
      0,
      0,
      0,
      1,
      ...new TextEncoder().encode(json),
    ];
    bad(text(1, "{}"));
    bad(text(1, JSON.stringify({ m: "get", p: "/", h: [] })));
    bad(text(1, JSON.stringify({ m: "GET", p: "relative", h: [] })));
    bad(text(1, JSON.stringify({ m: "GET", p: "/a#b", h: [] })));
    bad(text(1, JSON.stringify({ m: "GET", p: "/", h: [["a"]] })));
    bad(text(4, JSON.stringify({ s: 99, h: [] })));
    const longPath = JSON.stringify({
      m: "GET",
      p: `/${"a".repeat(MAX_REQUEST_HEAD_BYTES)}`,
      h: [],
    });
    bad(text(1, longPath));
    assert.isUndefined(decodeFrame(encodeData(1, new Uint8Array(MAX_DATA_BYTES + 1))));
    assert.isUndefined(decodeWsClose(new Uint8Array([3])));
  });
});
