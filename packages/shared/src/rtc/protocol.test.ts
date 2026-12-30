import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RtcPublicKeys } from "@t3tools/contracts/rtc";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Option from "effect/Option";

import {
  compressPublicKey,
  generateRtcKeys,
  keyId,
  makeReplayWindow,
  messageInfo,
  openVerified,
  pairingPsk,
  randomId,
  type RtcKeys,
  pinnedKeysFromLink,
  sealMessage,
  type VerifiedRtcPublicKeys,
} from "./protocol.ts";
import type { RtcPrivateKey } from "./rtcCrypto.ts";

// Derived independently with node:crypto; they lock the wire format across versions.
const VECTOR = {
  env: EnvironmentId.make("6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b"),
  keys: {
    sig: "BN63uMsgbCbRS1HUULhxdSUgMyyG5OYGSvBXg7GZR0S_QRSmsagpTOpa_MBN8Mm_YK9ialsrmD7zyFwOCWlLCmV7iIoI7dP1SIHIX5k7a5Fg-PEeHzXb-hXht4JgDa8JlA",
    kem: "BD_dG4-bNu8ozCz4A9eFE_lK2aTcyTfL73OeHODuQVuk9wMQKk2cWdX-EMiAkIeA2IrE6HXLPnAl4Id2evUCKkiR85CVgm5-vwJVKilll0cuDikI1AE7t_exDQpH4RrnaQ",
  },
  kid: "rtc1:6ZNf0itB_djHj-ucBm1y7UPvO2QjwcskGsCZJbUROLM",
  psk: "d8ac0ea214ff87756f843e7c8ad282efe894b90cc7f24702efa47e65000b13ed553e05a2aa6a377a642de1a8b8915832",
};

const ENV = VECTOR.env;
const CODE = "23456789ABCD";
const NOW = 1_800_000_000_000;
const SDP = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";
const hex = (buffer: ArrayBuffer) => Buffer.from(buffer).toString("hex");

const base = (sender: RtcKeys, iat = NOW) => ({
  v: 1 as const,
  env: ENV,
  kid: sender.kid,
  iat,
  nonce: randomId(),
});
const offer = (client: RtcKeys, iat?: number) => ({
  ...base(client, iat),
  typ: "offer" as const,
  sdp: SDP,
  reply: `f10-reply-${randomId()}`,
  query: "",
});
const pairOffer = (client: RtcKeys, keys: RtcPublicKeys = client.publicKeys) => ({
  ...offer(client),
  typ: "pair-offer" as const,
  keys,
});
const srv = { op: 3, sv: "0.0.1" };
const answer = (env: RtcKeys) => ({
  ...base(env),
  typ: "answer" as const,
  re: randomId(),
  sdp: SDP,
  srv,
});
const pairAnswer = (env: RtcKeys, keys: RtcPublicKeys = env.publicKeys) => ({
  ...answer(env),
  typ: "pair-answer" as const,
  keys,
  mb: `f10-in-test-${randomId()}`,
});

const parties = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  return {
    env: yield* generateRtcKeys(),
    client: yield* generateRtcKeys(),
    other: yield* generateRtcKeys(),
  };
});

/** As a client pins them: compressed into a link, then decompressed. */
const verifiedKeys = (keys: RtcKeys) =>
  Effect.succeed(
    Option.getOrThrow(
      pinnedKeysFromLink({
        sig: Option.getOrThrow(compressPublicKey(keys.publicKeys.sig)),
        kem: Option.getOrThrow(compressPublicKey(keys.publicKeys.kem)),
      }),
    ),
  );

const reasonOf = <A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "opened" }));

describe("rtc protocol", () => {
  it.effect("derives kid, info and the pairing PSK exactly", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* keyId(VECTOR.keys.sig), VECTOR.kid);
      assert.strictEqual(
        new TextDecoder().decode(messageInfo(ENV, "pair-answer")),
        `f10-rtc/v1\0${ENV}\0pair-answer\0e2c`,
      );
      assert.strictEqual(
        new TextDecoder().decode(messageInfo(ENV, "offer")),
        `f10-rtc/v1\0${ENV}\0offer\0c2e`,
      );
      const psk = yield* pairingPsk(CODE);
      assert.strictEqual(hex(psk.key), VECTOR.psk);
      assert.strictEqual(new TextDecoder().decode(psk.id), "f10-pairing/v1");
    }),
  );

  it.effect("round-trips every message type in PSK and base mode", () =>
    Effect.gen(function* () {
      const { env, client } = yield* parties;
      const pairOfferPayload = pairOffer(client);
      const openedPairOffer = yield* openVerified({
        frame: yield* sealMessage({
          payload: pairOfferPayload,
          sender: client,
          recipient: yield* verifiedKeys(env),
          pairingCode: CODE,
        }),
        environmentId: ENV,
        typ: "pair-offer",
        recipient: env.kem,
        pairingCode: CODE,
      });
      assert.deepStrictEqual(openedPairOffer, pairOfferPayload);

      const pairAnswerPayload = pairAnswer(env);
      const openedPairAnswer = yield* openVerified({
        frame: yield* sealMessage({
          payload: pairAnswerPayload,
          sender: env,
          recipient: openedPairOffer.keys,
          pairingCode: CODE,
        }),
        environmentId: ENV,
        typ: "pair-answer",
        recipient: client.kem,
        pairingCode: CODE,
        signer: env.publicKeys,
      });
      assert.deepStrictEqual(openedPairAnswer, pairAnswerPayload);

      const offerPayload = offer(client);
      const openedOffer = yield* openVerified({
        frame: yield* sealMessage({
          payload: offerPayload,
          sender: client,
          recipient: env.publicKeys,
        }),
        environmentId: ENV,
        typ: "offer",
        recipient: env.kem,
        signer: client.publicKeys,
      });
      assert.deepStrictEqual(openedOffer, offerPayload);

      const refusal = {
        ...base(env),
        typ: "answer" as const,
        re: randomId(),
        sdp: "" as const,
        srv,
        error: "orchestration_protocol_incompatible" as const,
      };
      for (const payload of [answer(env), refusal]) {
        const opened = yield* openVerified({
          frame: yield* sealMessage({ payload, sender: env, recipient: client.publicKeys }),
          environmentId: ENV,
          typ: "answer",
          recipient: client.kem,
          signer: env.publicKeys,
        });
        assert.deepStrictEqual(opened, payload);
      }
    }),
  );

  it.effect("fails each check on open with its reason", () =>
    Effect.gen(function* () {
      const { env, client, other } = yield* parties;
      const envVerified: VerifiedRtcPublicKeys = yield* verifiedKeys(env);
      const clientVerified: VerifiedRtcPublicKeys = yield* verifiedKeys(client);
      const sealedOffer = yield* sealMessage({
        payload: offer(client),
        sender: client,
        recipient: env.publicKeys,
      });
      const openOffer = (overrides: {
        readonly frame?: Uint8Array;
        readonly environmentId?: string;
        readonly recipient?: RtcPrivateKey;
        readonly signer?: RtcPublicKeys;
      }) =>
        reasonOf(
          openVerified({
            frame: sealedOffer,
            environmentId: ENV,
            typ: "offer",
            recipient: env.kem,
            signer: client.publicKeys,
            ...overrides,
          }),
        );
      const tampered = (index: number) => {
        const frame = sealedOffer.slice();
        frame[index]! ^= 1;
        return frame;
      };
      const sealOffer = (sender: RtcKeys, iat?: number) =>
        sealMessage({ payload: offer(sender, iat), sender, recipient: env.publicKeys });
      const pairOfferFrame = yield* sealMessage({
        payload: pairOffer(client),
        sender: client,
        recipient: envVerified,
        pairingCode: CODE,
      });
      const openPairOffer = (frame: Uint8Array, pairingCode: string) =>
        reasonOf(
          openVerified({
            frame,
            environmentId: ENV,
            typ: "pair-offer",
            recipient: env.kem,
            pairingCode,
          }),
        );
      const openPairAnswer = (frame: Uint8Array) =>
        reasonOf(
          openVerified({
            frame,
            environmentId: ENV,
            typ: "pair-answer",
            recipient: client.kem,
            pairingCode: CODE,
            signer: env.publicKeys,
          }),
        );

      const rows: ReadonlyArray<readonly [string, Effect.Effect<string>, string]> = [
        ["opens as sent", openOffer({}), "opened"],
        ["other environment", openOffer({ environmentId: "other" }), "unopened"],
        ["other recipient key", openOffer({ recipient: other.kem }), "unopened"],
        ["tampered ciphertext", openOffer({ frame: tampered(sealedOffer.length - 1) }), "unopened"],
        ["tampered enc", openOffer({ frame: tampered(5) }), "unopened"],
        ["truncated", openOffer({ frame: sealedOffer.slice(0, 150) }), "unopened"],
        [
          "other frame tag (0x00 was the cleartext bundle)",
          openOffer({ frame: Uint8Array.from([0x00, ...sealedOffer.subarray(1)]) }),
          "unopened",
        ],
        [
          "answer direction opened as an offer",
          reasonOf(
            openVerified({
              frame: yield* sealMessage({
                payload: answer(client),
                sender: client,
                recipient: env.publicKeys,
              }),
              environmentId: ENV,
              typ: "offer",
              recipient: env.kem,
              signer: client.publicKeys,
            }),
          ),
          "unopened",
        ],
        ["offer opened as a pair-offer", openPairOffer(sealedOffer, CODE), "unopened"],
        [
          "pair-offer with the wrong code",
          openPairOffer(pairOfferFrame, "ZZZZZZZZZZZZ"),
          "unopened",
        ],
        ["pair-offer with the right code", openPairOffer(pairOfferFrame, CODE), "opened"],
        [
          "pair-offer opened without PSK",
          reasonOf(
            openVerified({
              frame: pairOfferFrame,
              environmentId: ENV,
              typ: "offer",
              recipient: env.kem,
              signer: client.publicKeys,
            }),
          ),
          "unopened",
        ],
        ["oversized frame", openOffer({ frame: new Uint8Array(4_000) }), "oversized"],
        [
          "another device signed (checked before decoding)",
          openOffer({ frame: yield* sealOffer(other), signer: client.publicKeys }),
          "signature",
        ],
        [
          "signed by the device under another kid",
          openOffer({
            frame: yield* sealMessage({
              payload: { ...offer(client), kid: other.kid },
              sender: { ...client, kid: other.kid },
              recipient: env.publicKeys,
            }),
          }),
          "kid",
        ],
        [
          "offer opened with a pairing code",
          reasonOf(
            openVerified({
              frame: sealedOffer,
              environmentId: ENV,
              typ: "offer",
              recipient: env.kem,
              signer: client.publicKeys,
              ...({ pairingCode: CODE } as {}),
            }),
          ),
          "malformed",
        ],
        [
          "pair-offer sealed without a pairing code",
          reasonOf(
            sealMessage({
              payload: pairOffer(client),
              sender: client,
              recipient: envVerified,
              ...({} as { pairingCode: string }),
            }),
          ),
          "malformed",
        ],
        [
          "pair-offer whose kid is not its keys'",
          openPairOffer(
            yield* sealMessage({
              payload: pairOffer(client, other.publicKeys),
              sender: client,
              recipient: envVerified,
              pairingCode: CODE,
            }),
            CODE,
          ),
          "kid",
        ],
        [
          "pair-offer whose keys are not the signer's",
          openPairOffer(
            yield* sealMessage({
              payload: { ...pairOffer(client, other.publicKeys), kid: other.kid },
              sender: { ...client, kid: other.kid },
              recipient: envVerified,
              pairingCode: CODE,
            }),
            CODE,
          ),
          "signature",
        ],
        [
          "kid claims the device but another key signed",
          openOffer({ frame: yield* sealOffer({ ...other, kid: client.kid }) }),
          "signature",
        ],
        ["iat 61 s old", openOffer({ frame: yield* sealOffer(client, NOW - 61_000) }), "stale"],
        ["iat 61 s ahead", openOffer({ frame: yield* sealOffer(client, NOW + 61_000) }), "stale"],
        ["iat 60 s old", openOffer({ frame: yield* sealOffer(client, NOW - 60_000) }), "opened"],
        [
          "pair-answer carrying other keys",
          openPairAnswer(
            yield* sealMessage({
              payload: pairAnswer(env, other.publicKeys),
              sender: env,
              recipient: clientVerified,
              pairingCode: CODE,
            }),
          ),
          "keys",
        ],
      ];
      for (const [name, effect, expected] of rows) {
        assert.strictEqual(yield* effect, expected, name);
      }
    }),
  );

  it.effect("pins exactly the keys a link carries", () =>
    Effect.gen(function* () {
      const { env } = yield* parties;
      assert.deepStrictEqual<RtcPublicKeys>(yield* verifiedKeys(env), env.publicKeys);
      const compressed = Option.getOrThrow(compressPublicKey(VECTOR.keys.sig));
      assert.strictEqual(compressed.length, 66);
      assert.isTrue(Option.isNone(compressPublicKey("not a key")));
    }),
  );

  it.effect("refuses replays and fails closed when the window is full", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const window = makeReplayWindow({ capacity: 2 });
      const first = { kid: "a", nonce: randomId(), iat: NOW };
      assert.strictEqual(yield* reasonOf(window.accept(first)), "opened");
      assert.strictEqual(yield* reasonOf(window.accept(first)), "replay");
      assert.strictEqual(
        yield* reasonOf(window.accept({ kid: "b", nonce: randomId(), iat: NOW })),
        "opened",
      );
      const third = { kid: "c", nonce: randomId(), iat: NOW };
      assert.strictEqual(yield* reasonOf(window.accept(third)), "replay_window_full");
      // Once the first two would be stale anyway, they make room.
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(yield* reasonOf(window.accept({ ...third, iat: NOW + 61_000 })), "opened");
      // An expired nonce seen again is recorded afresh, so it can't be replayed after that.
      assert.strictEqual(yield* reasonOf(window.accept({ ...first, iat: NOW + 61_000 })), "opened");
      assert.strictEqual(yield* reasonOf(window.accept({ ...first, iat: NOW + 61_000 })), "replay");
    }),
  );

  it.effect("keeps one signer to its share of the window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const window = makeReplayWindow({ capacity: 10, perKid: 2 });
      const accept = (kid: string) => reasonOf(window.accept({ kid, nonce: randomId(), iat: NOW }));
      assert.strictEqual(yield* accept("flooder"), "opened");
      assert.strictEqual(yield* accept("flooder"), "opened");
      assert.strictEqual(yield* accept("flooder"), "replay_window_full");
      assert.strictEqual(yield* accept("other"), "opened");
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(
        yield* reasonOf(window.accept({ kid: "flooder", nonce: randomId(), iat: NOW + 61_000 })),
        "opened",
      );
    }),
  );
});
