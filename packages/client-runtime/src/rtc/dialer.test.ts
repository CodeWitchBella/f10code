import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { RtcEnvironmentPins, RtcMailboxTopic } from "@t3tools/contracts/rtc";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import { formatRtcPairingLink, parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import {
  compressPublicKey,
  decodeFrameBody,
  generateRtcKeys,
  openVerified,
  randomId,
  type RtcKeys,
  sealMessage,
} from "@t3tools/shared/rtc/protocol";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import * as RtcDialer from "./dialer.ts";
import { rtcDialConnectionError } from "./failures.ts";
import { connectGuest, joinGuestLink } from "./guest.ts";
import { RtcDialGate, type RtcPeer, RtcPeerFactory } from "./peer.ts";

const ENV = EnvironmentId.make("environment-rtc");
const NTFY_URL = "https://ntfy.test";
const DEVICE_MAILBOX: RtcMailboxTopic = `f10-in-test-${"D".repeat(22)}`;
const PAIRING_MAILBOX: RtcMailboxTopic = `f10-in-test-${"P".repeat(22)}`;
const CODE = "ABCDEFGHJKMN";
const STUN = "stun:stun.test:3478";
const SERVER = { op: ORCHESTRATION_PROTOCOL_VERSION, sv: "1.0.0" };
const CERTIFICATE = new Uint8Array([48, 1, 2, 3]).buffer;
const OTHER_CERTIFICATE = new Uint8Array([48, 9, 9, 9]).buffer;

const fingerprint = async (der: ArrayBuffer) => {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(":");
};

const answerSdp = (marker: string) =>
  Effect.promise(
    async () => `v=0\r\na=fingerprint:sha-256 ${await fingerprint(CERTIFICATE)}\r\na=${marker}\r\n`,
  );

/** ntfy over an in-memory HttpClient; `respond` plays the environment on each publish. */
function makeNtfy(respond: (topic: string, frame: Uint8Array) => Effect.Effect<void>) {
  const subscribers = new Map<string, Array<ReadableStreamDefaultController<Uint8Array>>>();
  const encoder = new TextEncoder();
  let id = 0;
  const line = (event: object) => encoder.encode(`${JSON.stringify(event)}\n`);
  const publishes: Array<{ headers: ReadonlyArray<string>; search: string }> = [];
  const deliver = (topic: string, frame: Uint8Array) =>
    Effect.sync(() => {
      const message = Base64Url.encode(frame);
      for (const controller of subscribers.get(topic) ?? []) {
        try {
          controller.enqueue(line({ id: String(++id), event: "message", topic, message }));
        } catch {
          // A subscription a cancelled dial closed.
        }
      }
    });
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (request.method === "POST") {
        publishes.push({
          headers: Object.entries(request.headers).map(([name, value]) =>
            name === "content-length" ? name : `${name}: ${value}`,
          ),
          search: url.search,
        });
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        yield* respond(url.pathname.slice(1), Option.getOrThrow(decodeFrameBody(body)));
        return HttpClientResponse.fromWeb(request, new Response("{}"));
      }
      const topics = url.pathname.split("/")[1]!.split(",");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(line({ id: "open", event: "open" }));
          for (const topic of topics) {
            subscribers.set(topic, [...(subscribers.get(topic) ?? []), controller]);
          }
        },
      });
      return HttpClientResponse.fromWeb(request, new Response(stream));
    }),
  );
  return { layer: Layer.succeed(HttpClient.HttpClient, client), deliver, publishes };
}

/** A peer whose channel opens once an answer is applied, presenting `certificate`. */
function makePeer(certificate: ArrayBuffer | "unsupported" = CERTIFICATE, onClose = () => {}) {
  const applied: Array<string> = [];
  const created: Array<string | undefined> = [];
  const guests: Array<boolean> = [];
  let closed = 0;
  const openListeners: Array<(event: unknown) => void> = [];
  const channel = {
    readyState: "connecting",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: () => {},
    close: () => {},
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === "open") openListeners.push(listener);
    },
  };
  const peer: RtcPeer = {
    channel: channel as DataChannelLike,
    httpChannel: () => undefined,
    createOffer: async () => "v=0\r\n",
    acceptAnswer: async (sdp) => {
      applied.push(sdp);
      channel.readyState = "open";
      for (const listener of openListeners) listener(undefined);
    },
    remoteCertificates: () => (certificate === "unsupported" ? certificate : [certificate]),
    onFailed: () => {},
    path: async () => undefined,
    close: () => {
      closed += 1;
      onClose();
    },
  };
  const layer = Layer.succeed(RtcPeerFactory, {
    create: ({ stun, guest }) => {
      created.push(stun);
      guests.push(guest === true);
      return peer;
    },
  });
  return { peer, applied, created, guests, closed: () => closed, layer };
}

/** Counts replies the dialer ignored, so a test can close the reply window after them. */
const ignoredReplies = Effect.gen(function* () {
  const ignored = yield* Queue.unbounded<void>();
  const layer = Logger.layer(
    [
      Logger.make(({ message }) => {
        if (String(message).includes("failed verification")) Queue.offerUnsafe(ignored, undefined);
      }),
    ],
    { mergeWithExisting: false },
  );
  return { ignored, layer };
});

const makeParties = Effect.gen(function* () {
  const environment = yield* generateRtcKeys();
  const client = yield* generateRtcKeys();
  const attacker = yield* generateRtcKeys();
  const pins: RtcEnvironmentPins = {
    nt: NTFY_URL,
    mailbox: DEVICE_MAILBOX,
    keys: environment.publicKeys,
    clientKid: client.kid,
  };
  return { environment, client, attacker, pins };
});

const openOffer = (frame: Uint8Array, environment: RtcKeys, client: RtcKeys) =>
  openVerified({
    frame,
    environmentId: ENV,
    typ: "offer",
    recipient: environment.kem,
    signer: client.publicKeys,
  }).pipe(Effect.orDie);

const sealAnswer = (
  sender: RtcKeys,
  client: RtcKeys,
  fields: {
    readonly re: string;
    readonly sdp: string;
    readonly error?: string;
    readonly op?: number;
    readonly stun?: string;
    readonly iat?: number;
  },
) =>
  sealMessage({
    payload:
      fields.error === undefined
        ? {
            v: 1,
            typ: "answer",
            env: ENV,
            kid: sender.kid,
            iat: fields.iat ?? 0,
            nonce: randomId(),
            re: fields.re,
            sdp: fields.sdp,
            srv: SERVER,
            ...(fields.stun === undefined ? {} : { stun: fields.stun }),
          }
        : {
            v: 1,
            typ: "answer",
            env: ENV,
            kid: sender.kid,
            iat: fields.iat ?? 0,
            nonce: randomId(),
            re: fields.re,
            sdp: "",
            error: fields.error,
            srv: { ...SERVER, op: fields.op ?? SERVER.op },
          },
    sender,
    recipient: client.publicKeys,
  }).pipe(Effect.orDie);

describe("RtcDialer", () => {
  it.effect("ignores forged answers and reports them when the reply window closes", () =>
    Effect.gen(function* () {
      const { environment, client, attacker, pins } = yield* makeParties;
      const { ignored, layer: logs } = yield* ignoredReplies;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          // Signed by another key, and bytes that are not a sealed frame at all.
          const forged = yield* sealAnswer(attacker, client, {
            re: offer.nonce,
            sdp: yield* answerSdp("forged"),
          });
          yield* ntfy.deliver(offer.reply, forged);
          yield* ntfy.deliver(offer.reply, new Uint8Array([1, 2, 3, 4]));
        }),
      );
      const { layer: peers } = makePeer();
      const dialing = yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
      }).pipe(
        Effect.flip,
        Effect.provide([ntfy.layer, peers, logs]),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.forkChild,
      );
      yield* Queue.take(ignored);
      yield* Queue.take(ignored);
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(dialing);
      expect(error).toMatchObject({ reason: "unverified_answers", rejected: 2, stale: false });
      expect(rtcDialConnectionError(error, "desk")).toMatchObject({
        _tag: "ConnectionTransientError",
        failureCause: "rtc_unverified_answers",
        hop: "signaling",
      });
    }),
  );

  it.effect("blames the clock only for an answer to its own offer signed out of the window", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      yield* TestClock.adjust("2 hours");
      const dialWith = (answer: (offer: { readonly nonce: string }) => Effect.Effect<Uint8Array>) =>
        Effect.gen(function* () {
          const { ignored, layer: logs } = yield* ignoredReplies;
          const ntfy = makeNtfy((topic, frame) =>
            Effect.gen(function* () {
              if (topic !== DEVICE_MAILBOX) return;
              const offer = yield* openOffer(frame, environment, client);
              yield* ntfy.deliver(offer.reply, yield* answer(offer));
            }),
          );
          const dialing = yield* RtcDialer.dial({
            environmentId: ENV,
            pins,
            keys: client,
            query: "",
          }).pipe(
            Effect.flip,
            Effect.provide([ntfy.layer, makePeer().layer, logs]),
            Effect.provideService(References.MinimumLogLevel, "Debug"),
            Effect.forkChild,
          );
          yield* Queue.take(ignored);
          yield* TestClock.adjust("15 seconds");
          return rtcDialConnectionError(yield* Fiber.join(dialing), "desk");
        });

      // A hostile relay replaying a genuine answer from long ago says nothing about this clock.
      const replayed = yield* dialWith(() =>
        Effect.gen(function* () {
          return yield* sealAnswer(environment, client, {
            re: randomId(),
            sdp: yield* answerSdp("old"),
            iat: (yield* Clock.currentTimeMillis) - 3_600_000,
          });
        }),
      );
      expect(replayed).toMatchObject({ failureCause: "rtc_unverified_answers" });

      const skewed = yield* dialWith((offer) =>
        Effect.gen(function* () {
          return yield* sealAnswer(environment, client, {
            re: offer.nonce,
            sdp: yield* answerSdp("skewed"),
            iat: (yield* Clock.currentTimeMillis) + 3_600_000,
          });
        }),
      );
      expect(skewed).toMatchObject({ failureCause: "clock_skew" });
    }),
  );

  it.effect("applies only the answer to its own offer", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          // A genuine answer to an earlier offer, replayed into this dial.
          const replayed = yield* sealAnswer(environment, client, {
            re: randomId(),
            sdp: yield* answerSdp("replayed"),
          });
          const current = yield* sealAnswer(environment, client, {
            re: offer.nonce,
            sdp: yield* answerSdp("current"),
          });
          yield* ntfy.deliver(offer.reply, replayed);
          yield* ntfy.deliver(offer.reply, current);
        }),
      );
      const { peer, applied, layer: peers } = makePeer();
      const opened = yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
      }).pipe(Effect.provide([ntfy.layer, peers]));
      expect(opened).toBe(peer);
      expect(applied).toEqual([yield* answerSdp("current")]);
      // CORS-simple, so a browser can read ntfy's 429 instead of a failed preflight.
      expect(ntfy.publishes).toEqual([
        {
          headers: ["content-type: text/plain", "content-length"],
          search: "?firebase=no",
        },
      ]);
    }),
  );

  it.effect("dials only in the foreground and cancels a dial the app leaves", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      let answering = false;
      const offered = yield* Queue.unbounded<void>();
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          Queue.offerUnsafe(offered, undefined);
          if (!answering) return;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, {
              re: offer.nonce,
              sdp: yield* answerSdp("current"),
            }),
          );
        }),
      );
      let foreground = false;
      const listeners = new Set<(foreground: boolean) => void>();
      const setForeground = (next: boolean) => {
        foreground = next;
        for (const listener of listeners) listener(next);
      };
      const gate = Layer.succeed(RtcDialGate, {
        isForeground: () => foreground,
        onChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });
      const peerClosed = yield* Queue.unbounded<void>();
      const {
        peer,
        created,
        closed,
        layer: peers,
      } = makePeer(CERTIFICATE, () => Queue.offerUnsafe(peerClosed, undefined));
      const dialing = yield* RtcDialer.dialInForeground({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
      }).pipe(Effect.provide([ntfy.layer, peers, gate]), Effect.forkChild);

      yield* TestClock.adjust("20 seconds");
      expect(created).toEqual([]);
      expect(ntfy.publishes).toEqual([]);

      setForeground(true);
      yield* Queue.take(offered);
      setForeground(false);
      yield* Queue.take(peerClosed);
      expect(closed()).toBe(1);
      const publishedBeforeResume = ntfy.publishes.length;
      yield* TestClock.adjust("20 seconds");
      expect(ntfy.publishes.length).toBe(publishedBeforeResume);

      answering = true;
      setForeground(true);
      expect(yield* Fiber.join(dialing)).toBe(peer);
      expect(created).toHaveLength(2);
      expect(listeners.size).toBe(0);
    }),
  );

  it.effect("a dial sends one offer, and a late answer to an earlier dial is not a bad one", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const offers: Array<{ readonly nonce: string; readonly reply: string }> = [];
      const offered = yield* Queue.unbounded<void>();
      const answer = (re: string, sdp: string) =>
        Effect.flatMap(answerSdp(sdp), (sdp) => sealAnswer(environment, client, { re, sdp }));
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          offers.push(offer);
          if (offers.length > 1) {
            yield* ntfy.deliver(offer.reply, yield* answer(offers[0]!.nonce, "late"));
          }
          if (offers.length > 2) yield* ntfy.deliver(offer.reply, yield* answer(offer.nonce, "a"));
          Queue.offerUnsafe(offered, undefined);
        }),
      );
      const { peer, applied, layer: peers } = makePeer();
      const dial = RtcDialer.dial({ environmentId: ENV, pins, keys: client, query: "" });
      yield* Effect.gen(function* () {
        for (const count of [1, 2]) {
          const dialing = yield* Effect.forkChild(Effect.flip(dial));
          yield* Queue.take(offered);
          yield* TestClock.adjust("15 seconds");
          expect(yield* Fiber.join(dialing)).toMatchObject({ reason: "no_answer" });
          expect(offers).toHaveLength(count);
        }
        expect(yield* dial).toBe(peer);
        expect(applied).toEqual([yield* answerSdp("a")]);
        expect(new Set(offers.map((offer) => offer.reply)).size).toBe(1);

        RtcDialer.forgetDials(ENV, DEVICE_MAILBOX);
        yield* dial;
        expect(offers[3]!.reply).not.toBe(offers[0]!.reply);
      }).pipe(Effect.provide([ntfy.layer, peers]));
    }),
  );

  it.effect.each([
    { case: "names a STUN server the pins lack", pinned: undefined, answered: STUN },
    { case: "names another STUN server", pinned: "stun:old.test:3478", answered: STUN },
    { case: "has no STUN server any more", pinned: STUN, answered: undefined },
  ])("an answer that $case re-dials once with it and saves it", ({ pinned, answered }) =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      let offers = 0;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          offers += 1;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, {
              re: offer.nonce,
              sdp: yield* answerSdp(`answer-${offers}`),
              ...(answered === undefined ? {} : { stun: answered }),
            }),
          );
        }),
      );
      const { applied, created, closed, layer: peers } = makePeer();
      const saved: Array<string | undefined> = [];
      yield* RtcDialer.dial({
        environmentId: ENV,
        pins: pinned === undefined ? pins : { ...pins, stun: pinned },
        keys: client,
        query: "",
        saveStun: (stun) => Effect.sync(() => saved.push(stun)),
      }).pipe(Effect.provide([ntfy.layer, peers]));
      expect(created).toEqual([pinned, answered]);
      expect(closed()).toBe(1);
      // The first answer is never applied: its peer offered without the environment's srflx peer.
      expect(applied).toEqual([yield* answerSdp("answer-2")]);
      expect(saved).toEqual([answered]);
    }),
  );

  it.effect("ignores a saved STUN URL this client cannot use", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, { re: offer.nonce, sdp: yield* answerSdp("a") }),
          );
        }),
      );
      const { created, layer: peers } = makePeer();
      yield* RtcDialer.dial({
        environmentId: ENV,
        pins: { ...pins, stun: "turn:relay.test" },
        keys: client,
        query: "",
      }).pipe(Effect.provide([ntfy.layer, peers]));
      // No STUN on either side: one dial, no re-dial.
      expect(created).toEqual([undefined]);
    }),
  );

  it.effect.each([
    { case: "without a STUN server says so", answered: undefined, withoutStun: true },
    { case: "with a STUN server", answered: STUN, withoutStun: undefined },
  ])("a failed connection $case", ({ answered, withoutStun }) =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, {
              re: offer.nonce,
              sdp: yield* answerSdp("a"),
              ...(answered === undefined ? {} : { stun: answered }),
            }),
          );
        }),
      );
      const { peer } = makePeer();
      const peers = Layer.succeed(RtcPeerFactory, {
        create: () => ({ ...peer, acceptAnswer: () => Promise.reject(new Error("ICE failed")) }),
      });
      const error = yield* Effect.flip(
        RtcDialer.dial({
          environmentId: ENV,
          pins: answered === undefined ? pins : { ...pins, stun: answered },
          keys: client,
          query: "",
        }).pipe(Effect.provide([ntfy.layer, peers])),
      );
      expect(error.reason).toBe("peer_failed");
      expect(error.withoutStun).toBe(withoutStun);
    }),
  );

  it.effect.each([
    { case: "is not the signed one", certificate: OTHER_CERTIFICATE, refused: true },
    {
      case: "cannot be read (no getRemoteCertificates)",
      certificate: "unsupported" as const,
      refused: false,
    },
  ])("a channel whose DTLS certificate $case", ({ certificate, refused }) =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, { re: offer.nonce, sdp: yield* answerSdp("a") }),
          );
        }),
      );
      const { layer: peers } = makePeer(certificate);
      const dial = RtcDialer.dial({ environmentId: ENV, pins, keys: client, query: "" }).pipe(
        Effect.provide([ntfy.layer, peers]),
      );
      if (refused) expect((yield* Effect.flip(dial)).reason).toBe("certificate_mismatch");
      else yield* dial;
    }),
  );

  it.effect("a revoked device's signed refusal blocks retries until it pairs again", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          yield* ntfy.deliver(
            offer.reply,
            yield* sealAnswer(environment, client, { re: offer.nonce, sdp: "", error: "revoked" }),
          );
        }),
      );
      const { applied, layer: peers } = makePeer();
      const error = yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
      }).pipe(Effect.flip, Effect.provide([ntfy.layer, peers]));
      expect(applied).toEqual([]);
      expect(rtcDialConnectionError(error, "desk")).toMatchObject({
        _tag: "ConnectionBlockedError",
        failureCause: "rtc_revoked",
        hop: "server",
      });
    }),
  );

  it.effect("surfaces a signed refusal as a typed incompatibility", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== DEVICE_MAILBOX) return;
          const offer = yield* openOffer(frame, environment, client);
          const refusal = yield* sealAnswer(environment, client, {
            re: offer.nonce,
            sdp: "",
            error: "orchestration_protocol_incompatible",
            op: ORCHESTRATION_PROTOCOL_VERSION + 1,
          });
          yield* ntfy.deliver(offer.reply, refusal);
        }),
      );
      const { applied, layer: peers } = makePeer();
      const error = yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
      }).pipe(Effect.flip, Effect.provide([ntfy.layer, peers]));
      expect(error).toMatchObject({
        reason: "refused",
        refusal: "orchestration_protocol_incompatible",
      });
      expect(applied).toEqual([]);
      expect(rtcDialConnectionError(error, "desk")).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "unsupported",
        failureCause: "rtc_refused",
      });
    }),
  );

  it.effect("pairs with the keys the link pins at the verified answer", () =>
    Effect.gen(function* () {
      const { environment, attacker } = yield* makeParties;
      const compressed = (key: string) => Option.getOrThrow(compressPublicKey(key));
      const url = Option.getOrThrow(
        formatRtcPairingLink("https://f10.test", {
          token: CODE,
          env: ENV,
          sig: compressed(environment.publicKeys.sig),
          kem: compressed(environment.publicKeys.kem),
          nt: NTFY_URL,
          mb: PAIRING_MAILBOX,
        }),
      );
      const link = parseRtcPairingLink(url);
      if (link._tag !== "Valid") return expect.unreachable();
      const offers: Array<string> = [];
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic !== PAIRING_MAILBOX) return;
          offers.push(Base64Url.encode(frame));
          const offer = yield* openVerified({
            frame,
            environmentId: ENV,
            typ: "pair-offer",
            recipient: environment.kem,
            pairingCode: CODE,
          }).pipe(Effect.orDie);
          const pairAnswer = (sender: RtcKeys) =>
            Effect.gen(function* () {
              return yield* sealMessage({
                payload: {
                  v: 1,
                  typ: "pair-answer",
                  env: ENV,
                  kid: sender.kid,
                  iat: 0,
                  nonce: randomId(),
                  re: offer.nonce,
                  sdp: yield* answerSdp("paired"),
                  keys: sender.publicKeys,
                  mb: DEVICE_MAILBOX,
                  srv: SERVER,
                  stun: STUN,
                },
                sender,
                recipient: offer.keys,
                pairingCode: CODE,
              }).pipe(Effect.orDie);
            });
          // A hostile ntfy that knows the code answers with its own keys, which the link doesn't pin.
          yield* ntfy.deliver(offer.reply, yield* pairAnswer(attacker));
          yield* ntfy.deliver(offer.reply, yield* pairAnswer(environment));
        }),
      );
      const { applied, created, closed, layer: peers } = makePeer();
      const { ignored, layer: logs } = yield* ignoredReplies;
      const pairing = yield* Effect.gen(function* () {
        const keys = yield* RtcDialer.generateKeys;
        const dial = yield* Effect.forkChild(
          RtcDialer.pair({ link, keys, query: "", label: "Laptop" }),
        );
        yield* Queue.take(ignored);
        return yield* Fiber.join(dial);
      }).pipe(
        Effect.provide([ntfy.layer, peers, logs]),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
      expect(offers).toHaveLength(1);
      expect(pairing.environmentId).toBe(ENV);
      expect(pairing.pins).toEqual({
        nt: NTFY_URL,
        mailbox: DEVICE_MAILBOX,
        keys: environment.publicKeys,
        clientKid: pairing.keys.kid,
        stun: STUN,
      });
      // Pairing never waits for the channel; the supervisor's dial connects, with STUN.
      expect(created).toEqual([undefined]);
      expect(applied).toEqual([]);
      expect(closed()).toBe(1);
    }),
  );
});

const LOCAL_OFFER_SDP = [
  "v=0",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "a=candidate:1 1 udp 2130706431 127.0.0.1 50000 typ host",
  "a=candidate:2 1 udp 2130706430 192.168.1.20 50001 typ host",
  "",
].join("\r\n");

/** A peer offering `LOCAL_OFFER_SDP` whose DTLS may stall once ICE connects. */
const makeLocalPeer = Effect.fnUntraced(function* (options: {
  readonly dtls: "connects" | "stalls" | "slow";
  /** `manual`: ICE connects when `connectIce` runs. */
  readonly ice?: "immediate" | "manual";
  readonly dtls13?: true;
}) {
  const base = makePeer();
  const iceConnected = yield* Queue.unbounded<void>();
  let iceListener: (() => void) | undefined;
  const peer: RtcPeer = {
    ...base.peer,
    createOffer: async () => LOCAL_OFFER_SDP,
    acceptAnswer:
      options.dtls === "connects"
        ? base.peer.acceptAnswer
        : async (sdp) => {
            base.applied.push(sdp);
          },
    onIceConnected: (listener) => {
      iceListener = listener;
      if (options.ice !== "manual") listener();
      Queue.offerUnsafe(iceConnected, undefined);
    },
    dtlsConnected: () => options.dtls !== "stalls",
  };
  return {
    applied: base.applied,
    iceConnected,
    connectIce: () => iceListener?.(),
    layer: Layer.succeed(RtcPeerFactory, {
      create: () => peer,
      ...(options.dtls13 === undefined ? {} : { dtls13: options.dtls13 }),
    }),
  };
});

/** Plays the environment's gateway on the local transport: one answer per offer. */
const localGateway = Effect.fnUntraced(function* (
  environment: RtcKeys,
  client: RtcKeys,
  seen: Array<{ readonly topic: string; readonly sdp: string }>,
) {
  const offers = yield* Queue.unbounded<{
    readonly topic: string;
    readonly body: string;
    readonly resolve: (reply: string) => void;
  }>();
  yield* Effect.gen(function* () {
    const { topic, body, resolve } = yield* Queue.take(offers);
    const offer = yield* openOffer(Option.getOrThrow(decodeFrameBody(body)), environment, client);
    seen.push({ topic, sdp: offer.sdp });
    const answer = yield* sealAnswer(environment, client, {
      re: offer.nonce,
      sdp: yield* answerSdp("local"),
    });
    resolve(Base64Url.encode(answer));
  }).pipe(Effect.forever, Effect.forkChild);
  return RtcDialer.localSignaling(
    (topic, body) =>
      new Promise<string>((resolve) => Queue.offerUnsafe(offers, { topic, body, resolve })),
  );
});

/** ntfy must not be touched by a locally signaled dial. */
const noNtfy = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("ntfy used")),
);

describe("RtcGuest", () => {
  it.effect("joins and dials as a guest, naming the orchestration protocol it speaks", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const compressed = (key: string) => Option.getOrThrow(compressPublicKey(key));
      const url = Option.getOrThrow(
        formatRtcPairingLink("https://f10.test", {
          token: CODE,
          env: ENV,
          sig: compressed(environment.publicKeys.sig),
          kem: compressed(environment.publicKeys.kem),
          nt: NTFY_URL,
          mb: PAIRING_MAILBOX,
        }),
      );
      const link = parseRtcPairingLink(`${url}&g=${"g".repeat(22)}`);
      if (link._tag !== "Guest") return expect.unreachable();
      const query = `orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`;
      const pairOffers = yield* Queue.unbounded<{ readonly query: string; label?: unknown }>();
      const ntfy = makeNtfy((topic, frame) =>
        Effect.gen(function* () {
          if (topic === PAIRING_MAILBOX) {
            const offer = yield* openVerified({
              frame,
              environmentId: ENV,
              typ: "pair-offer",
              recipient: environment.kem,
              pairingCode: CODE,
            }).pipe(Effect.orDie);
            return yield* Queue.offer(pairOffers, offer);
          }
          const offer = yield* openOffer(frame, environment, client);
          expect(offer.query).toBe(query);
          const answer = yield* sealAnswer(environment, client, {
            re: offer.nonce,
            sdp: yield* answerSdp("guest"),
          });
          yield* ntfy.deliver(offer.reply, answer);
        }),
      );
      const { guests, closed, layer: peers } = makePeer();
      yield* Effect.gen(function* () {
        const joining = yield* Effect.forkChild(joinGuestLink(link));
        const offer = yield* Queue.take(pairOffers);
        expect(offer.query).toBe(query);
        expect(offer.label).toBeUndefined();
        yield* Fiber.interrupt(joining);
        const connection = yield* connectGuest({
          environmentId: ENV,
          pins,
          keys: client,
          saveStun: () => Effect.void,
        });
        const closedBefore = closed();
        connection.close();
        yield* Effect.promise(() => connection.closed);
        expect(closed()).toBe(closedBefore + 1);
      }).pipe(Effect.provide([ntfy.layer, peers]));
      expect(guests).toEqual([true, true]);
    }),
  );
});

describe("RtcDialer signaling transports", () => {
  it.effect("signals within this machine, keeping loopback candidates, without ntfy", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const seen: Array<{ readonly topic: string; readonly sdp: string }> = [];
      const signaling = yield* localGateway(environment, client, seen);
      const { applied, layer } = yield* makeLocalPeer({ dtls: "connects" });
      yield* RtcDialer.dial({ environmentId: ENV, pins, keys: client, query: "", signaling }).pipe(
        Effect.provide([noNtfy, layer]),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]!.topic).toBe(DEVICE_MAILBOX);
      expect(seen[0]!.sdp).toContain(" 127.0.0.1 50000 typ host");
      expect(seen[0]!.sdp).toContain(" 192.168.1.20 50001 typ host");
      expect(applied).toEqual([yield* answerSdp("local")]);
    }),
  );

  it.effect("a gateway that drops the offer is no answer", () =>
    Effect.gen(function* () {
      const { client, pins } = yield* makeParties;
      const signaling = RtcDialer.localSignaling(async () => null);
      const error = yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
        signaling,
      }).pipe(
        Effect.flip,
        Effect.provide([noNtfy, (yield* makeLocalPeer({ dtls: "connects" })).layer]),
      );
      expect(error).toMatchObject({ reason: "no_answer", stage: "answer" });
    }),
  );

  it.effect("tells a DTLS handshake that stalls after ICE connects from a dead path", () =>
    Effect.gen(function* () {
      const { environment, client, pins } = yield* makeParties;
      const dialWith = (dtls: "stalls" | "slow", ice?: "manual", dtls13?: true) =>
        Effect.gen(function* () {
          const signaling = yield* localGateway(environment, client, []);
          const peer = yield* makeLocalPeer({
            dtls,
            ...(ice === undefined ? {} : { ice }),
            ...(dtls13 === undefined ? {} : { dtls13 }),
          });
          const dialing = yield* RtcDialer.dial({
            environmentId: ENV,
            pins,
            keys: client,
            query: "",
            signaling,
          }).pipe(Effect.flip, Effect.provide([noNtfy, peer.layer]), Effect.forkChild);
          yield* Queue.take(peer.iceConnected);
          return { dialing, connectIce: peer.connectIce };
        });
      const stallWith = (dtls13?: true) =>
        Effect.gen(function* () {
          const { dialing } = yield* dialWith("stalls", undefined, dtls13);
          yield* TestClock.adjust("5 seconds");
          return yield* Fiber.join(dialing);
        });
      const stall = stallWith();

      // One stall may be a lossy path: neutral copy. A second in a row blames the browser.
      const first = yield* stall;
      expect(first).toMatchObject({ reason: "dtls_stalled" });
      expect(first.repeated).toBeUndefined();
      const firstError = rtcDialConnectionError(first, "desk");
      expect(firstError).toMatchObject({ _tag: "ConnectionTransientError", hop: "device" });
      expect(firstError.detail).not.toContain("DTLS 1.3");
      const second = yield* stall;
      expect(second).toMatchObject({ reason: "dtls_stalled", repeated: true });
      expect(rtcDialConnectionError(second, "desk").detail).toContain("DTLS 1.3");

      // A dial that connects starts the count again.
      yield* RtcDialer.dial({
        environmentId: ENV,
        pins,
        keys: client,
        query: "",
        signaling: yield* localGateway(environment, client, []),
      }).pipe(Effect.provide([noNtfy, (yield* makeLocalPeer({ dtls: "connects" })).layer]));
      expect((yield* stall).repeated).toBeUndefined();

      // ICE connected 2 s before the connect window closed: too short to call it a stall.
      const late = yield* dialWith("stalls", "manual");
      yield* TestClock.adjust("13 seconds");
      late.connectIce();
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(late.dialing)).toMatchObject({ reason: "peer_failed" });

      // DTLS finished but the channel is slow to open: not a stall; the connect window decides.
      const slow = yield* dialWith("slow");
      yield* TestClock.adjust("5 seconds");
      expect(slow.dialing.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(slow.dialing)).toMatchObject({ reason: "peer_failed" });

      // The desktop app's own Chromium always offers DTLS 1.3: repeated stalls stay the path's.
      expect((yield* stallWith(true)).repeated).toBeUndefined();
      expect((yield* stallWith(true)).repeated).toBeUndefined();
    }),
  );
});
