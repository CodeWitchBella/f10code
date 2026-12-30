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
    readonly zeroPayload?: number;
    readonly reason: string;
  }>;
  readonly nodeHello: string;
  /** Hostile Node frames for the gateway's link.rs; Node checks only that they are well formed. */
  readonly invalid_n2g: ReadonlyArray<{
    readonly name: string;
    readonly bytes: string;
    readonly zeroPayload?: number;
    readonly expect: "fault" | "drop" | "ignore" | "apply" | "incompatible";
  }>;
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fromHex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const bytesOf = (entry: { readonly bytes: string; readonly zeroPayload?: number }) => {
  const head = fromHex(entry.bytes);
  const bytes = new Uint8Array(head.byteLength + (entry.zeroPayload ?? 0));
  bytes.set(head);
  return bytes;
};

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
    case 0x0b:
      return { type: "narrowed", saved: json.saved } as unknown as GatewayFrame;
    case 0x0d:
      return { type: "guests", guests: json.guests } as unknown as GatewayFrame;
    case 0x0c:
      return { type: "stageResult", result: json } as unknown as GatewayFrame;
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
    case 0x13:
      return { type: "stageUpdate", ...json } as NodeFrame;
    case 0x14:
      return { type: "revokeGuest", ...json } as NodeFrame;
    case 0x15:
      return { type: "revokeGuestLink", ...json } as NodeFrame;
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

  it.each(fixture.invalid)("refuses: $name", (entry) => {
    try {
      decodeAll(bytesOf(entry));
      assert.fail("accepted");
    } catch (error) {
      assert.isTrue(isLinkProtocolError(error));
      assert.strictEqual((error as { reason: string }).reason, entry.reason);
    }
  });

  it("Node's HELLO in the gateway vectors is the one Node encodes", () => {
    assert.strictEqual(fixture.nodeHello, fromNode.find((frame) => frame.type === 0x01)?.bytes);
  });

  // Whole frames, so each vector tests the gateway's check and not its framing, except the cap.
  it.each(fixture.invalid_n2g)("gateway vector is well framed: $name", (entry) => {
    const reader = new LinkFrameReader();
    if (entry.name === "length over 1 MiB") {
      assert.throws(() => reader.push(bytesOf(entry)));
      return;
    }
    assert.isNotEmpty(reader.push(bytesOf(entry)));
    assert.strictEqual(reader.pending, 0);
  });
});
