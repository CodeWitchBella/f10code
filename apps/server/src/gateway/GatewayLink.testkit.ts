// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fake gateway's end of the link is a Node Duplex, like the real fd socket.
import * as NodeStream from "node:stream";

import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import {
  type GatewayGuest,
  type GatewayStatus,
  type Identity,
  LINK_PROTOCOL,
  LinkFrameReader,
  type StageResult,
  T_CLOSE,
  T_CREDIT,
  T_DATA_BIN,
  T_DATA_TEXT,
  T_GUESTS,
  T_HELLO,
  T_NARROWED,
  T_OPEN,
  T_REVOKED,
  T_SESSION,
  T_SESSIONS,
  T_STAGE_RESULT,
  T_STATUS,
} from "./linkFrames.ts";

export interface LinkFrame {
  readonly type: number;
  readonly chan: number;
  readonly payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One frame as the gateway writes it. */
const encodeFrame = (type: number, chan: number, payload: Uint8Array): Uint8Array => {
  const bytes = new Uint8Array(9 + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 5 + payload.byteLength);
  view.setUint8(4, type);
  view.setUint32(5, chan);
  bytes.set(payload, 9);
  return bytes;
};

export const jsonOf = (frame: LinkFrame): unknown => JSON.parse(decoder.decode(frame.payload));

/** A session as the gateway describes it, valid for a day from `now`. */
export const identity = (
  id: string,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  now: number,
): Identity => ({
  sessionId: AuthSessionId.make(id),
  subject: "one-time-token",
  label: id,
  scopes,
  kid: `rtc1:${id}`,
  issuedAt: now,
  expiresAt: now + 24 * 60 * 60 * 1000,
  local: false,
});

/** One browser of a guest, as the gateway describes it on OPEN. */
export const guestIdentity = (id: string, shareId: string, now: number): Identity => ({
  ...identity(id, [], now),
  subject: "guest",
  label: "Guest",
  guest: RtcGuestShareId.make(shareId),
});

/**
 * The gateway's end of an in-memory link: `node` goes to `GatewayLink.layerSocket`, the rest
 * writes gateway frames and reads what Node sent, in order.
 */
export const makeFakeGateway = Effect.gen(function* () {
  const [node, gateway] = NodeStream.duplexPair();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      node.destroy();
      gateway.destroy();
    }),
  );
  const frames = yield* Queue.unbounded<LinkFrame>();
  const reader = new LinkFrameReader();
  gateway.on("data", (chunk: Buffer) => {
    for (const frame of reader.push(chunk)) Queue.offerUnsafe(frames, frame);
  });
  const write = (type: number, chan: number, payload: Uint8Array) =>
    void gateway.write(encodeFrame(type, chan, payload));
  const json = (type: number, chan: number, value: unknown) =>
    write(type, chan, encoder.encode(JSON.stringify(value)));

  return {
    node: node as NodeStream.Duplex,
    write,
    /** `proto` alone is how a gateway before protocol 2 says it. */
    hello: (
      overrides: {
        readonly dev?: boolean;
        readonly proto?: number;
        readonly takesUpdates?: boolean;
      } = {},
    ) =>
      json(T_HELLO, 0, {
        ...(overrides.proto === undefined
          ? { proto: LINK_PROTOCOL.min, protoMax: LINK_PROTOCOL.max }
          : { proto: overrides.proto }),
        gateway: "0.0.0-test",
        environmentId: null,
        dev: overrides.dev ?? false,
        fence: "none",
        ...(overrides.takesUpdates === undefined ? {} : { takesUpdates: overrides.takesUpdates }),
      }),
    sessions: (identities: ReadonlyArray<Identity>) =>
      json(T_SESSIONS, 0, {
        sessions: identities.map((identity) => ({ ...identity, connected: false })),
      }),
    guests: (guests: ReadonlyArray<GatewayGuest>) => json(T_GUESTS, 0, { guests }),
    status: (status: GatewayStatus) => json(T_STATUS, 0, status),
    session: (identity: Identity) => json(T_SESSION, 0, identity),
    open: (
      chan: number,
      input: {
        readonly peer: number;
        readonly kind: "rpc" | "http" | "hook";
        readonly identity?: Identity;
        readonly query?: string;
      },
    ) => json(T_OPEN, chan, input),
    data: (chan: number, data: string | Uint8Array) =>
      typeof data === "string"
        ? write(T_DATA_TEXT, chan, encoder.encode(data))
        : write(T_DATA_BIN, chan, data),
    credit: (chan: number, bytes: number) => {
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, bytes);
      write(T_CREDIT, chan, payload);
    },
    close: (chan: number) => json(T_CLOSE, chan, {}),
    closePeer: (peer: number) => json(T_CLOSE, 0, { peer }),
    revoked: (sessionId: string) => json(T_REVOKED, 0, { sessionId }),
    narrowed: (saved: boolean) => json(T_NARROWED, 0, { saved }),
    stageResult: (result: StageResult) => json(T_STAGE_RESULT, 0, result),
    /** The gateway closes the link, as when it exits. */
    end: () => void gateway.end(),
    take: Queue.take(frames),
    /** The next frame Node sent of `type`; frames of other types before it are dropped. */
    next: Effect.fn("FakeGateway.next")(function* (type: number) {
      while (true) {
        const frame = yield* Queue.take(frames);
        if (frame.type === type) return frame;
      }
    }),
  };
});

export type FakeGateway = Effect.Success<typeof makeFakeGateway>;
