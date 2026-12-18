import { assert, describe, expectTypeOf, it } from "@effect/vitest";
import { EnvironmentId, type RtcKeyId, type RtcPublicKeys } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  compressPublicKey,
  generateRtcKeys,
  openVerified,
  pinnedKeysFromLink,
  randomId,
  type RtcKeys,
  sealMessage,
  type WebRtcKeys,
} from "./protocol.ts";
import {
  RtcCrypto,
  RtcCryptoDefect,
  type RtcCryptoService,
  type RtcKeyMaterial,
  type RtcNativeKey,
  type RtcPrivateKey,
} from "./rtcCrypto.ts";

const ENV = EnvironmentId.make("6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b");
const CODE = "23456789ABCD";
const NOW = 1_800_000_000_000;
const SDP = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";

/** Like a native provider: keys are opaque handles, the material stays behind them. */
const nativeLike = (web: RtcCryptoService) => {
  const vault = new Map<number, RtcKeyMaterial>();
  const calls: Array<string> = [];
  const material = (key: RtcPrivateKey) => {
    if (!("_tag" in key)) throw new Error("a WebCrypto key reached the native provider");
    return vault.get(key.handle as number)!;
  };
  const provider: RtcCryptoService = {
    digest: (algorithm, data) => web.digest(algorithm, data),
    generateKeys: async (options) => {
      const generated = await web.generateKeys(options);
      const handle: RtcNativeKey = { _tag: "RtcNativeKey", handle: vault.size };
      vault.set(vault.size, generated);
      return { sig: handle, kem: handle, publicKeys: generated.publicKeys };
    },
    sign: (key, data) => {
      calls.push("sign");
      return web.sign(material(key).sig, data);
    },
    verify: (signer, signature, data) => {
      calls.push("verify");
      return web.verify(signer, signature, data);
    },
    seal: (input) => {
      calls.push(input.psk === undefined ? "seal" : "seal-psk");
      return web.seal(input);
    },
    open: (input) => {
      calls.push(input.psk === undefined ? "open" : "open-psk");
      return web.open({ ...input, key: material(input.key).kem });
    },
  };
  return { provider, calls };
};

const pinned = (keys: RtcKeys) =>
  Option.getOrThrow(
    pinnedKeysFromLink({
      sig: Option.getOrThrow(compressPublicKey(keys.publicKeys.sig)),
      kem: Option.getOrThrow(compressPublicKey(keys.publicKeys.kem)),
    }),
  );

const base = (sender: RtcKeys) => ({
  v: 1 as const,
  env: ENV,
  kid: sender.kid,
  iat: NOW,
  nonce: randomId(),
});

describe("RtcCrypto", () => {
  it.effect("routes signing and sealing through a provided provider, both directions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const env = yield* generateRtcKeys();
      const { provider, calls } = nativeLike(yield* RtcCrypto);
      const asClient = Effect.provideService(RtcCrypto, provider);
      const client = yield* generateRtcKeys().pipe(asClient);
      assert.strictEqual("_tag" in client.kem, true);

      const pairOffer = {
        ...base(client),
        typ: "pair-offer" as const,
        sdp: SDP,
        reply: `f10-reply-${randomId()}`,
        query: "",
        keys: client.publicKeys,
      };
      const sealedOffer = yield* sealMessage({
        payload: pairOffer,
        sender: client,
        recipient: pinned(env),
        pairingCode: CODE,
      }).pipe(asClient);
      const openedOffer = yield* openVerified({
        frame: sealedOffer,
        environmentId: ENV,
        typ: "pair-offer",
        recipient: env.kem,
        pairingCode: CODE,
      });
      assert.deepStrictEqual(openedOffer.keys, client.publicKeys);

      const answer = {
        ...base(env),
        typ: "answer" as const,
        re: randomId(),
        sdp: SDP,
        srv: { op: 3, sv: "0.0.1" },
      };
      const sealedAnswer = yield* sealMessage({
        payload: answer,
        sender: env,
        recipient: client.publicKeys,
      });
      const openedAnswer = yield* openVerified({
        frame: sealedAnswer,
        environmentId: ENV,
        typ: "answer",
        recipient: client.kem,
        signer: env.publicKeys,
      }).pipe(asClient);
      assert.deepStrictEqual(openedAnswer, answer);
      assert.deepStrictEqual(calls, ["sign", "seal-psk", "open", "verify"]);

      // A native key given to the WebCrypto default is a wiring bug, not an unopened message.
      const misrouted = yield* Effect.exit(
        openVerified({
          frame: sealedAnswer,
          environmentId: ENV,
          typ: "answer",
          recipient: client.kem,
          signer: env.publicKeys,
        }),
      );
      assert.isTrue(Exit.hasDies(misrouted));
    }),
  );

  it.effect("dies with a clear defect where neither WebCrypto nor a provider exists", () =>
    Effect.gen(function* () {
      vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
      const exit = yield* Effect.exit(generateRtcKeys()).pipe(
        Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())),
      );
      assert.isTrue(Exit.isFailure(exit));
      const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      assert.instanceOf(defect, RtcCryptoDefect);
      assert.match(String((defect as RtcCryptoDefect).message), /needs WebCrypto/);
    }),
  );

  it("keeps the web IndexedDB record shape", () => {
    expectTypeOf<WebRtcKeys>().toEqualTypeOf<{
      readonly sig: CryptoKeyPair;
      readonly kem: CryptoKeyPair;
      readonly publicKeys: RtcPublicKeys;
      readonly kid: RtcKeyId;
    }>();
    expectTypeOf<WebRtcKeys>().toExtend<RtcKeys>();
  });
});
