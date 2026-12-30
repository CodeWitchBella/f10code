// Access management with an environment's gateway over the peer's "f10-auth" channel, beside its
// "rpc" and "http" channels. Node never sees this channel; the gateway re-checks the caller's
// session on every request, so nothing here decides who may do what.
import {
  RTC_AUTH_EVENTS,
  RTC_AUTH_MAX_MESSAGE_BYTES,
  RTC_AUTH_OPS,
  type RtcAuthArgs,
  type RtcAuthEventKind,
  type RtcAuthEventPayload,
  type RtcAuthOp,
  RtcAuthRequestError,
  type RtcAuthRequestOp,
  type RtcAuthResult,
  RtcAuthServerMessage,
  type RtcAuthSubscribeOp,
} from "@t3tools/contracts/rtcAuth";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { RtcPeer } from "./peer.ts";

export class RtcAuthUnavailable extends Schema.TaggedError<RtcAuthUnavailable>()(
  "RtcAuthUnavailable",
  {
    reason: Schema.Literals([
      /** No connected peer, or a platform without the channel. */
      "not_connected",
      /** The environment's route is not RTC, so no gateway answers on it. */
      "no_gateway",
      /** The channel closed: the peer went away, or the gateway closed it. */
      "closed",
      "timeout",
      /** The gateway sent something this client can't read. */
      "protocol",
      /** No RTC form: a bearer pairing credential, for example; RTC routes pair with a link. */
      "unsupported",
    ]),
  },
) {
  override get message() {
    return `f10-auth unavailable: ${this.reason}`;
  }
}

export type RtcAuthFailure = RtcAuthUnavailable | RtcAuthRequestError;

/** A subscription's result, then each event that follows it. */
export type RtcAuthUpdate<Op extends RtcAuthSubscribeOp> =
  | { readonly _tag: "Initial"; readonly value: RtcAuthResult<Op> }
  | { readonly _tag: "Event"; readonly seq: number; readonly value: RtcAuthEventPayload<Op> };

export interface RtcAuthClient {
  readonly request: <Op extends RtcAuthRequestOp>(
    op: Op,
    args: RtcAuthArgs<Op>,
  ) => Effect.Effect<RtcAuthResult<Op>, RtcAuthFailure>;
  /** Fails with `RtcAuthUnavailable` once the channel closes; resubscribe on the next peer. */
  readonly subscribe: <Op extends RtcAuthSubscribeOp>(
    op: Op,
  ) => Stream.Stream<RtcAuthUpdate<Op>, RtcAuthFailure>;
}

/** `settings.test` runs ntfy checks of its own before it answers. */
const REQUEST_TIMEOUT = Duration.seconds(20);

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(RtcAuthServerMessage));
const utf8 = new TextEncoder();

// The wire is JSON: dates travel as ISO strings, as on the RPC socket. Compiled once per op; the
// casts give back the per-op types the tables lose (`decodeResult`, `encodeArgs`, `decodeEvent`).
const jsonCodec = (schema: Schema.Top) =>
  Schema.toCodecJson(schema as unknown as Schema.Codec<unknown, unknown>);
const decoderOf = (schema: Schema.Top) => Schema.decodeUnknownOption(jsonCodec(schema));
const resultDecoders = Object.fromEntries(
  Object.entries(RTC_AUTH_OPS).map(([op, spec]) => [op, decoderOf(spec.result)]),
) as Record<RtcAuthOp, (input: unknown) => Option.Option<unknown>>;
const argsEncoders = Object.fromEntries(
  Object.entries(RTC_AUTH_OPS).map(([op, spec]) => [
    op,
    Schema.encodeUnknownOption(jsonCodec(spec.args)),
  ]),
) as Record<RtcAuthOp, (input: unknown) => Option.Option<unknown>>;
const eventDecoders = Object.fromEntries(
  Object.entries(RTC_AUTH_EVENTS).map(([kind, schema]) => [kind, decoderOf(schema)]),
) as Record<RtcAuthEventKind, (input: unknown) => Option.Option<unknown>>;

const decodeResult = <Op extends RtcAuthOp>(op: Op, raw: unknown) =>
  resultDecoders[op](raw) as Option.Option<RtcAuthResult<Op>>;
const encodeArgs = (op: RtcAuthOp, args: unknown) => argsEncoders[op](args);
const decodeEvent = <Op extends RtcAuthSubscribeOp>(op: Op, payload: unknown) =>
  eventDecoders[RTC_AUTH_OPS[op].event](payload) as Option.Option<RtcAuthEventPayload<Op>>;

interface Handlers {
  readonly result: (raw: unknown) => void;
  readonly fail: (error: RtcAuthFailure) => void;
}

interface Subscriber {
  readonly kind: RtcAuthEventKind;
  readonly event: (seq: number, payload: unknown) => void;
  readonly fail: (error: RtcAuthFailure) => void;
}

const protocolError = () => new RtcAuthUnavailable({ reason: "protocol" });
const timeoutError = () => new RtcAuthUnavailable({ reason: "timeout" });

/**
 * A client over one "f10-auth" channel, open or still opening: requests match responses by id,
 * events go to the subscriptions of their kind. Closing the channel fails everything pending.
 */
export const makeRtcAuthChannelClient = (channel: DataChannelLike): RtcAuthClient => {
  let nextId = 1;
  let closed: RtcAuthUnavailable | undefined;
  const pending = new Map<number, Handlers & { readonly op: RtcAuthOp }>();
  const subscribers = new Set<Subscriber>();
  // By id, so a request given up on before the channel opened is never sent.
  const queued = new Map<number, string>();

  const shutdown = (reason: "closed" | "protocol") => {
    if (closed !== undefined) return;
    closed = new RtcAuthUnavailable({ reason });
    const failed = closed;
    const waiting = [...pending.values(), ...subscribers];
    pending.clear();
    subscribers.clear();
    queued.clear();
    for (const handlers of waiting) handlers.fail(failed);
  };

  const send = (text: string) => {
    try {
      channel.send(text);
    } catch {
      shutdown("closed");
    }
  };

  channel.addEventListener("open", () => {
    const texts = [...queued.values()];
    queued.clear();
    for (const text of texts) send(text);
  });
  channel.addEventListener("close", () => shutdown("closed"));
  channel.addEventListener("error", () => shutdown("closed"));
  channel.addEventListener("message", (event) => {
    if (closed !== undefined) return;
    const data = (event as { readonly data?: unknown }).data;
    const message = typeof data === "string" ? decodeMessage(data) : Option.none();
    if (Option.isNone(message)) {
      // A frame without a readable id can't be matched to its request.
      shutdown("protocol");
      channel.close();
      return;
    }
    const value = message.value;
    if ("ev" in value) {
      for (const subscriber of subscribers) {
        if (subscriber.kind === value.ev) subscriber.event(value.seq, value.payload);
      }
      return;
    }
    const handlers = pending.get(value.id);
    // Timed out or interrupted.
    if (handlers === undefined) return;
    pending.delete(value.id);
    if (value.ok) handlers.result(value.result);
    else handlers.fail(new RtcAuthRequestError({ op: handlers.op, ...value.error }));
  });
  if (channel.readyState === "closing" || channel.readyState === "closed") shutdown("closed");

  /** Sends one request; returns what forgets it. `handlers` may run before it returns. */
  const start = (op: RtcAuthOp, args: unknown, handlers: Handlers): (() => void) => {
    if (closed !== undefined) {
      handlers.fail(closed);
      return () => {};
    }
    const encoded = encodeArgs(op, args);
    const id = nextId;
    const text = Option.isSome(encoded)
      ? JSON.stringify({ v: 1, id, op, args: encoded.value })
      : undefined;
    if (text === undefined || utf8.encode(text).length > RTC_AUTH_MAX_MESSAGE_BYTES) {
      handlers.fail(
        new RtcAuthRequestError({
          op,
          code: "invalid",
          ...(text === undefined ? {} : { detail: "too_large" }),
        }),
      );
      return () => {};
    }
    nextId += 1;
    pending.set(id, { op, ...handlers });
    if (channel.readyState === "open") send(text);
    else queued.set(id, text);
    return () => {
      pending.delete(id);
      queued.delete(id);
    };
  };

  return {
    request: <Op extends RtcAuthRequestOp>(op: Op, args: RtcAuthArgs<Op>) =>
      Effect.callback<RtcAuthResult<Op>, RtcAuthFailure>((resume) => {
        const forget = start(op, args, {
          result: (raw) =>
            resume(Effect.fromOption(decodeResult(op, raw)).pipe(Effect.mapError(protocolError))),
          fail: (error) => resume(Effect.fail(error)),
        });
        return Effect.sync(forget);
      }).pipe(
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () => Effect.fail(timeoutError()),
        }),
      ),
    subscribe: <Op extends RtcAuthSubscribeOp>(op: Op) =>
      Stream.callback<RtcAuthUpdate<Op>, RtcAuthFailure>((queue) =>
        Effect.gen(function* () {
          const kind = RTC_AUTH_OPS[op].event;
          const fail = (error: RtcAuthFailure) => Queue.failCauseUnsafe(queue, Cause.fail(error));
          // Events written before the result are already in it.
          let ready = false;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const subscriber: Subscriber = {
                kind,
                event: (seq, payload) => {
                  if (!ready) return;
                  const decoded = decodeEvent(op, payload);
                  if (Option.isNone(decoded)) return fail(protocolError());
                  Queue.offerUnsafe(queue, { _tag: "Event", seq, value: decoded.value });
                },
                fail,
              };
              subscribers.add(subscriber);
              const forget = start(
                op,
                {},
                {
                  result: (raw) => {
                    const decoded = decodeResult(op, raw);
                    if (Option.isNone(decoded)) return fail(protocolError());
                    ready = true;
                    Queue.offerUnsafe(queue, { _tag: "Initial", value: decoded.value });
                  },
                  fail,
                },
              );
              return () => {
                forget();
                subscribers.delete(subscriber);
              };
            }),
            (release) => Effect.sync(release),
          );
          // Only the result is due in time; events come whenever something changes.
          yield* Effect.sleep(REQUEST_TIMEOUT).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (!ready) fail(timeoutError());
              }),
            ),
            Effect.forkScoped,
          );
        }),
      ),
  };
};

/**
 * An RTC route's client: it follows the route's current peer (`attach`) and opens that peer's
 * channel on first use. Without a connected peer, calls fail with `RtcAuthUnavailable`; it never
 * dials itself, the route's supervisor does.
 */
export const makeRtcAuthLink = () => {
  let peer: RtcPeer | undefined;
  let current: { readonly peer: RtcPeer; readonly client: RtcAuthClient } | undefined;

  const clientOf = (): RtcAuthClient | undefined => {
    if (peer === undefined) return undefined;
    if (current?.peer === peer) return current.client;
    const channel = peer.authChannel?.();
    if (channel === undefined) return undefined;
    current = { peer, client: makeRtcAuthChannelClient(channel) };
    return current.client;
  };
  const notConnected = () => new RtcAuthUnavailable({ reason: "not_connected" });

  const client: RtcAuthClient = {
    request: (op, args) =>
      Effect.suspend(() => clientOf()?.request(op, args) ?? Effect.fail(notConnected())),
    subscribe: (op) =>
      Stream.suspend(() => clientOf()?.subscribe(op) ?? Stream.fail(notConnected())),
  };

  /** Follows `next` until the returned function runs; the channel closes with the peer. */
  const attach = (next: RtcPeer) => {
    peer = next;
    return () => {
      if (peer !== next) return;
      peer = undefined;
      current = undefined;
    };
  };

  return { client, attach };
};
