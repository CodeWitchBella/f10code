// The gateway ↔ Node link on fd 8: `u32 BE len | u8 type | u32 BE chan | payload`. The Rust codec
// tests against the same fixture (nix/f10-rtc-native/gateway/tests/fixtures/link-frames.json).
// Node may only narrow access: it never sends anything that grants.
import { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Node and the gateway are updated one after the other, so a new version keeps the last one.
 * 2 adds NARROWED. HELLO and STAGE_UPDATE never change: with them Node stages the gateway that ends
 * a mismatch. 3 adds guests: a gateway that hears 3 creates guest links and opens guests' channels.
 */
export const LINK_PROTOCOL = { min: 1, max: 3 } as const;

export const T_HELLO = 0x01;
export const T_OPEN = 0x02;
export const T_DATA_TEXT = 0x03;
export const T_DATA_BIN = 0x04;
export const T_CLOSE = 0x05;
export const T_CREDIT = 0x06;
export const T_SESSIONS = 0x07;
export const T_SESSION = 0x08;
export const T_REVOKED = 0x09;
export const T_STATUS = 0x0a;
export const T_NARROWED = 0x0b;
export const T_STAGE_RESULT = 0x0c;
export const T_GUESTS = 0x0d;
export const T_INFO = 0x10;
export const T_REVOKE = 0x11;
export const T_REVOKE_OTHERS = 0x12;
export const T_STAGE_UPDATE = 0x13;
export const T_REVOKE_GUEST = 0x14;
export const T_REVOKE_GUEST_LINK = 0x15;

const HEADER_BYTES = 9;
/** Bytes after the length field: type, chan and payload. */
const MAX_FRAME_LENGTH = 1024 * 1024;
/** One SCTP message: what a data channel carries at most. */
export const MAX_DATA_BYTES = 256 * 1024;

export class LinkProtocolError extends Schema.TaggedError<LinkProtocolError>()(
  "LinkProtocolError",
  {
    reason: Schema.Literals([
      "frame_length",
      "unknown_type",
      "payload",
      "order",
      "channel",
      "credit",
      "dev_gateway",
      "incompatible",
    ]),
    frameType: Schema.optionalKey(Schema.Number),
  },
) {
  override get message() {
    return `The gateway link broke its protocol: ${this.reason}`;
  }
}

export const isLinkProtocolError = Schema.is(LinkProtocolError);

/**
 * Who a channel belongs to. Times are epoch milliseconds. `kid` is the device's key id; `local`
 * marks a session over the desktop's local signaling.
 */
/** What a JS Date holds: a time outside it is a malformed frame, not a crash. */
const EpochMillis = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 }));

const IdentityWire = Schema.Struct({
  sessionId: AuthSessionId,
  subject: Schema.String,
  label: Schema.String,
  scopes: Schema.Array(Schema.String),
  kid: Schema.String,
  issuedAt: EpochMillis,
  expiresAt: EpochMillis,
  local: Schema.Boolean,
  /** The share id of a guest, whose `subject` is `guest` and who holds no scopes. */
  guest: Schema.optionalKey(RtcGuestShareId),
});

/** `guest` and the subject say the same, and a guest is remote and holds nothing. */
const isConsistent = (wire: typeof IdentityWire.Type) =>
  wire.subject === "guest"
    ? wire.guest !== undefined && wire.scopes.length === 0 && !wire.local
    : wire.guest === undefined;

const isScope = Schema.is(AuthEnvironmentScope);

export interface Identity extends Omit<typeof IdentityWire.Type, "scopes"> {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

/** Scope names this server doesn't know are dropped: dropping one only narrows. */
const toIdentity = (wire: typeof IdentityWire.Type): Identity => ({
  ...wire,
  scopes: wire.scopes.filter(isScope),
});

const GatewayHello = Schema.Struct({
  /** The lowest version it speaks; a protocol 1 gateway names only this one. */
  proto: Schema.Number,
  protoMax: Schema.optionalKey(Schema.Number),
  gateway: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  dev: Schema.Boolean,
  /** `full|flatpak|none` (KNOWN_FENCE_LEVELS); a newer gateway's level is logged, never fatal. */
  fence: Schema.String,
  /** An older gateway doesn't know STAGE_UPDATE, so only one that says this may get it. */
  takesUpdates: Schema.optionalKey(Schema.Boolean),
});

/** Fence levels this server knows (design §9.1, `RtcGatewayFenceLevel`). */
export const KNOWN_FENCE_LEVELS: ReadonlyArray<string> = ["full", "flatpak", "none"];

const Open = Schema.Struct({
  peer: Schema.Number,
  kind: Schema.Literals(["rpc", "http", "hook"]),
  query: Schema.optionalKey(Schema.String),
  identity: Schema.optionalKey(IdentityWire),
});

const Close = Schema.Struct({
  peer: Schema.optionalKey(Schema.Number),
  reason: Schema.optionalKey(Schema.String),
});

const Sessions = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ ...IdentityWire.fields, connected: Schema.Boolean })),
});

const Guests = Schema.Struct({
  guests: Schema.Array(
    Schema.Struct({ shareId: RtcGuestShareId, linkOpen: Schema.Boolean, expiresAt: EpochMillis }),
  ),
});

export type GatewayGuest = (typeof Guests.Type)["guests"][number];

const Revoked = Schema.Struct({ sessionId: AuthSessionId });

const Narrowed = Schema.Struct({ saved: Schema.Boolean });

const StageResult = Schema.Struct({
  version: Schema.String,
  /** `current|installing|refused`, with a refusal's `reason`; later gateways may add to both. */
  result: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

export type StageResult = typeof StageResult.Type;

export const GatewayStatusSchema = Schema.Struct({
  remote: Schema.Literals(["off", "unconfigured", "starting", "ready", "error"]),
  fence: Schema.String,
  warnings: Schema.Array(Schema.String),
  /** Only while the webhook listener is open. `public`: `url` is the user's public address. */
  webhooks: Schema.optionalKey(Schema.Struct({ url: Schema.String, public: Schema.Boolean })),
});

export type GatewayStatus = typeof GatewayStatusSchema.Type;

export type GatewayFrame =
  | { readonly type: "hello"; readonly hello: typeof GatewayHello.Type }
  | {
      readonly type: "open";
      readonly chan: number;
      readonly peer: number;
      readonly kind: "rpc" | "http" | "hook";
      readonly query: string;
      readonly identity: Identity | undefined;
    }
  | { readonly type: "data"; readonly chan: number; readonly data: string | Uint8Array }
  | { readonly type: "close"; readonly chan: number; readonly reason: string | undefined }
  | { readonly type: "closePeer"; readonly peer: number; readonly reason: string | undefined }
  | { readonly type: "credit"; readonly chan: number; readonly bytes: number }
  | { readonly type: "sessions"; readonly sessions: ReadonlyArray<Identity> }
  | { readonly type: "session"; readonly identity: Identity }
  | { readonly type: "revoked"; readonly sessionId: AuthSessionId }
  /** Every guest there is, on connect and on every change: one that is missing has ended. */
  | { readonly type: "guests"; readonly guests: ReadonlyArray<GatewayGuest> }
  /** Answers each revoke of any kind, in order: applied, and whether it is on disk. */
  | { readonly type: "narrowed"; readonly saved: boolean }
  | { readonly type: "stageResult"; readonly result: StageResult }
  | { readonly type: "status"; readonly status: GatewayStatus };

export type NodeFrame =
  | {
      readonly type: "hello";
      readonly server: string;
      readonly op: number;
      readonly environmentId: string;
      readonly name: string;
    }
  | {
      readonly type: "info";
      readonly name?: string;
      readonly server?: string;
      readonly op?: number;
      /** Node is saving its VMs: an ordinary stop gets longer. An older gateway ignores it. */
      readonly saving?: true;
    }
  | { readonly type: "data"; readonly chan: number; readonly data: string | Uint8Array }
  | { readonly type: "close"; readonly chan: number; readonly reason?: string }
  | { readonly type: "revoke"; readonly sessionId: AuthSessionId }
  | { readonly type: "revokeOthers"; readonly keepSessionId: AuthSessionId }
  /**
   * The guest's link and every browser, or only the link. Send neither to a gateway below protocol
   * 3: it takes an unknown type for a broken Node and restarts it.
   */
  | { readonly type: "revokeGuest"; readonly shareId: RtcGuestShareId }
  | { readonly type: "revokeGuestLink"; readonly shareId: RtcGuestShareId }
  /** `version`'s signed gateway release is in this home's runtime folder. */
  | { readonly type: "stageUpdate"; readonly version: string };

const encoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const frame = (type: number, chan: number, payload: Uint8Array): Uint8Array => {
  const bytes = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, HEADER_BYTES - 4 + payload.byteLength);
  view.setUint8(4, type);
  view.setUint32(5, chan);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
};

const json = (type: number, chan: number, value: unknown) =>
  frame(type, chan, encoder.encode(JSON.stringify(value)));

/** Throws a RangeError for DATA over one SCTP message; the caller checked the size already. */
export const encodeNodeFrame = (message: NodeFrame): Uint8Array => {
  switch (message.type) {
    case "hello":
      return json(T_HELLO, 0, {
        proto: [LINK_PROTOCOL.min, LINK_PROTOCOL.max],
        server: message.server,
        op: message.op,
        environmentId: message.environmentId,
        name: message.name,
      });
    case "info": {
      const { type: _, ...info } = message;
      return json(T_INFO, 0, info);
    }
    case "data": {
      const text = typeof message.data === "string";
      const payload = text ? encoder.encode(message.data as string) : (message.data as Uint8Array);
      if (payload.byteLength > MAX_DATA_BYTES) throw new RangeError("DATA over one message");
      return frame(text ? T_DATA_TEXT : T_DATA_BIN, message.chan, payload);
    }
    case "close":
      return json(
        T_CLOSE,
        message.chan,
        message.reason === undefined ? {} : { reason: message.reason },
      );
    case "revoke":
      return json(T_REVOKE, 0, { sessionId: message.sessionId });
    case "revokeOthers":
      return json(T_REVOKE_OTHERS, 0, { keepSessionId: message.keepSessionId });
    case "revokeGuest":
      return json(T_REVOKE_GUEST, 0, { shareId: message.shareId });
    case "revokeGuestLink":
      return json(T_REVOKE_GUEST_LINK, 0, { shareId: message.shareId });
    case "stageUpdate":
      return json(T_STAGE_UPDATE, 0, { version: message.version });
  }
};

const decodeHello = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayHello));
const decodeOpen = Schema.decodeUnknownOption(Schema.fromJsonString(Open));
const decodeClose = Schema.decodeUnknownOption(Schema.fromJsonString(Close));
const decodeSessions = Schema.decodeUnknownOption(Schema.fromJsonString(Sessions));
const decodeIdentity = Schema.decodeUnknownOption(Schema.fromJsonString(IdentityWire));
const decodeGuests = Schema.decodeUnknownOption(Schema.fromJsonString(Guests));
const decodeRevoked = Schema.decodeUnknownOption(Schema.fromJsonString(Revoked));
const decodeNarrowed = Schema.decodeUnknownOption(Schema.fromJsonString(Narrowed));
const decodeStageResult = Schema.decodeUnknownOption(Schema.fromJsonString(StageResult));
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayStatusSchema));

const text = (type: number, payload: Uint8Array) => {
  try {
    return textDecoder.decode(payload);
  } catch {
    throw new LinkProtocolError({ reason: "payload", frameType: type });
  }
};

const control = <A>(
  decode: (input: unknown) => Option.Option<A>,
  type: number,
  payload: Uint8Array,
): A => {
  const decoded = decode(text(type, payload));
  if (Option.isNone(decoded)) throw new LinkProtocolError({ reason: "payload", frameType: type });
  return decoded.value;
};

/** Guests come only with OPEN and GUESTS, never among the sessions Node keeps. */
const toDeviceIdentity = (type: number, wire: typeof IdentityWire.Type) => {
  if (wire.guest !== undefined || wire.subject === "guest") {
    throw new LinkProtocolError({ reason: "payload", frameType: type });
  }
  return toIdentity(wire);
};

const isU32 = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

/** One frame the gateway sent, or a LinkProtocolError for anything Node must never accept. */
export const decodeGatewayFrame = (
  type: number,
  chan: number,
  payload: Uint8Array,
): GatewayFrame => {
  switch (type) {
    case T_HELLO:
      return { type: "hello", hello: control(decodeHello, type, payload) };
    case T_OPEN: {
      const open = control(decodeOpen, type, payload);
      if (
        chan === 0 ||
        !isU32(open.peer) ||
        (open.identity !== undefined && !isConsistent(open.identity)) ||
        (open.identity?.guest !== undefined && open.kind !== "http")
      ) {
        throw new LinkProtocolError({ reason: "payload", frameType: type });
      }
      return {
        type: "open",
        chan,
        peer: open.peer,
        kind: open.kind,
        query: open.query ?? "",
        identity: open.identity === undefined ? undefined : toIdentity(open.identity),
      };
    }
    case T_DATA_TEXT: {
      if (payload.byteLength > MAX_DATA_BYTES) {
        throw new LinkProtocolError({ reason: "payload", frameType: type });
      }
      return { type: "data", chan, data: text(type, payload) };
    }
    case T_DATA_BIN:
      if (payload.byteLength > MAX_DATA_BYTES) {
        throw new LinkProtocolError({ reason: "payload", frameType: type });
      }
      // A copy: the payload is a view into the socket's chunk, which may be a pooled Buffer.
      return { type: "data", chan, data: new Uint8Array(payload) };
    case T_CLOSE: {
      const close = control(decodeClose, type, payload);
      if (chan !== 0) return { type: "close", chan, reason: close.reason };
      if (close.peer === undefined || !isU32(close.peer)) {
        throw new LinkProtocolError({ reason: "payload", frameType: type });
      }
      return { type: "closePeer", peer: close.peer, reason: close.reason };
    }
    case T_CREDIT:
      if (payload.byteLength !== 4) {
        throw new LinkProtocolError({ reason: "payload", frameType: type });
      }
      return {
        type: "credit",
        chan,
        bytes: new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0),
      };
    case T_SESSIONS:
      return {
        type: "sessions",
        sessions: control(decodeSessions, type, payload).sessions.map(
          ({ connected: _, ...identity }) => toDeviceIdentity(type, identity),
        ),
      };
    case T_SESSION:
      return {
        type: "session",
        identity: toDeviceIdentity(type, control(decodeIdentity, type, payload)),
      };
    case T_GUESTS:
      return { type: "guests", guests: control(decodeGuests, type, payload).guests };
    case T_REVOKED:
      return { type: "revoked", sessionId: control(decodeRevoked, type, payload).sessionId };
    case T_NARROWED:
      return { type: "narrowed", saved: control(decodeNarrowed, type, payload).saved };
    case T_STAGE_RESULT:
      return { type: "stageResult", result: control(decodeStageResult, type, payload) };
    case T_STATUS:
      return { type: "status", status: control(decodeStatus, type, payload) };
    default:
      throw new LinkProtocolError({ reason: "unknown_type", frameType: type });
  }
};

/**
 * Splits the link's byte stream into frames, copying only a frame that spans chunks. A length
 * outside the header..cap range is fatal at once, before the rest of the frame arrives.
 */
export class LinkFrameReader {
  private chunks: Array<Uint8Array> = [];
  private size = 0;

  /** Every complete frame in what has arrived so far. */
  push(chunk: Uint8Array): Array<{ type: number; chan: number; payload: Uint8Array }> {
    const frames: Array<{ type: number; chan: number; payload: Uint8Array }> = [];
    this.chunks.push(chunk);
    this.size += chunk.byteLength;
    while (this.size >= 4) {
      let head = this.chunks[0]!;
      if (head.byteLength < 4) head = this.join();
      const length = new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
      if (length < HEADER_BYTES - 4 || length > MAX_FRAME_LENGTH) {
        throw new LinkProtocolError({ reason: "frame_length" });
      }
      const total = 4 + length;
      if (this.size < total) break;
      if (head.byteLength < total) head = this.join();
      const view = new DataView(head.buffer, head.byteOffset, HEADER_BYTES);
      frames.push({
        type: view.getUint8(4),
        chan: view.getUint32(5),
        payload: head.subarray(HEADER_BYTES, total),
      });
      const rest = head.subarray(total);
      this.chunks.shift();
      if (rest.byteLength > 0) this.chunks.unshift(rest);
      this.size -= total;
    }
    return frames;
  }

  /** Bytes of a frame that hasn't fully arrived: the link ending here truncated it. */
  get pending() {
    return this.size;
  }

  private join() {
    const joined = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.chunks = [joined];
    return joined;
  }
}
