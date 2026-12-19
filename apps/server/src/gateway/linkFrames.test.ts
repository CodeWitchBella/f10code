// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads the golden fixture the Rust side shares.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import {
  decodeGatewayFrame,
  encodeNodeFrame,
  type GatewayFrame,
  isLinkProtocolError,
  LinkFrameReader,
  type NodeFrame,
} from "./linkFrames.ts";

interface FixtureFrame {
  readonly name: string;
  readonly dir: "g2n" | "n2g";
  readonly type: number;
  readonly chan: number;
  readonly json?: Record<string, unknown>;
  readonly text?: string;
  readonly hex?: string;
  readonly u32?: number;
  readonly expectScopes?: ReadonlyArray<string>;
  readonly bytes: string;
}

const fixture = JSON.parse(
  NodeFS.readFileSync(
    new URL(
      "../../../../nix/f10-rtc-native/gateway/tests/fixtures/link-frames.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  readonly frames: ReadonlyArray<FixtureFrame>;
  readonly invalid: ReadonlyArray<{
    readonly name: string;
    readonly bytes: string;
    readonly reason: string;
  }>;
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fromHex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

const decodeAll = (bytes: Uint8Array) =>
  new LinkFrameReader()
    .push(bytes)
    .map((raw) => decodeGatewayFrame(raw.type, raw.chan, raw.payload));

/** What Node should make of a gateway frame, read from the fixture's fields. */
const expectedGatewayFrame = (frame: FixtureFrame): GatewayFrame => {
  const json = frame.json ?? {};
  const identity = (value: unknown, scopes?: ReadonlyArray<string>) => {
    if (value === undefined) return undefined;
    const { connected: _, ...rest } = value as Record<string, unknown>;
    return { ...rest, ...(scopes === undefined ? {} : { scopes }) };
  };
  switch (frame.type) {
    case 0x01:
      return { type: "hello", hello: json } as unknown as GatewayFrame;
    case 0x02:
      return {
        type: "open",
        chan: frame.chan,
        peer: json.peer,
        kind: json.kind,
        query: json.query ?? "",
        identity: identity(json.identity),
      } as unknown as GatewayFrame;
    case 0x03:
      return { type: "data", chan: frame.chan, data: frame.text! };
    case 0x04:
      return { type: "data", chan: frame.chan, data: fromHex(frame.hex!) };
    case 0x05:
      return (frame.chan === 0
        ? { type: "closePeer", peer: json.peer, reason: json.reason }
        : { type: "close", chan: frame.chan, reason: json.reason }) as unknown as GatewayFrame;
    case 0x06:
      return { type: "credit", chan: frame.chan, bytes: frame.u32! };
    case 0x07:
      return {
        type: "sessions",
        sessions: (json.sessions as ReadonlyArray<unknown>).map((entry) => identity(entry)),
      } as unknown as GatewayFrame;
    case 0x08:
      return {
        type: "session",
        identity: identity(json, frame.expectScopes),
      } as unknown as GatewayFrame;
    case 0x09:
      return { type: "revoked", sessionId: json.sessionId } as unknown as GatewayFrame;
    default:
      return { type: "status", status: json } as unknown as GatewayFrame;
  }
};

/** The message Node encodes for a Node-to-gateway fixture frame. */
const nodeMessage = (frame: FixtureFrame): NodeFrame => {
  const json = frame.json ?? {};
  switch (frame.type) {
    case 0x01:
      return { type: "hello", ...json } as NodeFrame;
    case 0x10:
      return { type: "info", ...json };
    case 0x03:
      return { type: "data", chan: frame.chan, data: frame.text! };
    case 0x04:
      return { type: "data", chan: frame.chan, data: fromHex(frame.hex!) };
    case 0x05:
      return { type: "close", chan: frame.chan };
    case 0x11:
      return { type: "revoke", ...json } as NodeFrame;
    default:
      return { type: "revokeOthers", ...json } as NodeFrame;
  }
};

describe("link frames (golden fixture shared with the gateway)", () => {
  const toNode = fixture.frames.filter((frame) => frame.dir === "g2n");
  const fromNode = fixture.frames.filter((frame) => frame.dir === "n2g");

  it.each(toNode)("decodes gateway frame: $name", (frame) => {
    assert.deepStrictEqual(decodeAll(fromHex(frame.bytes)), [expectedGatewayFrame(frame)]);
  });

  it.each(fromNode)("encodes Node frame: $name", (frame) => {
    assert.strictEqual(hex(encodeNodeFrame(nodeMessage(frame))), frame.bytes);
  });

  it("splits frames at any chunk boundary", () => {
    const stream = fromHex(toNode.map((frame) => frame.bytes).join(""));
    const reader = new LinkFrameReader();
    const frames = [...stream].flatMap((byte) => reader.push(Uint8Array.of(byte)));
    assert.deepStrictEqual(
      frames.map((raw) => decodeGatewayFrame(raw.type, raw.chan, raw.payload)),
      toNode.map(expectedGatewayFrame),
    );
    assert.strictEqual(reader.pending, 0);
  });

  it.each(fixture.invalid)("refuses: $name", ({ bytes, reason }) => {
    try {
      decodeAll(fromHex(bytes));
      assert.fail("accepted");
    } catch (error) {
      assert.isTrue(isLinkProtocolError(error));
      assert.strictEqual((error as { reason: string }).reason, reason);
    }
  });
});
