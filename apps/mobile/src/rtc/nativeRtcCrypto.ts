import type { F10Rtc, F10RtcKeys } from "@t3tools/mobile-f10-rtc-native";
import type { RtcPublicKeys } from "@t3tools/contracts/rtc";
import {
  type Bytes,
  RtcCryptoDefect,
  type RtcCryptoService,
  type RtcNativeKey,
  type RtcPrivateKey,
} from "@t3tools/shared/rtc/rtcCrypto";
import * as Base64Url from "effect/encoding/Base64Url";

/** Both key pairs live in one native handle, so `sig` and `kem` are the same object. */
export const nativeRtcKey = (keys: F10RtcKeys): RtcNativeKey => ({
  _tag: "RtcNativeKey",
  handle: keys,
});

export const nativeKeysOf = (key: RtcPrivateKey): F10RtcKeys => {
  if (!("_tag" in key)) {
    throw new RtcCryptoDefect({ message: "A WebCrypto key reached the native RTC provider" });
  }
  return key.handle as F10RtcKeys;
};

export const nativePublicKeys = (keys: F10RtcKeys): RtcPublicKeys => ({
  sig: Base64Url.encode(new Uint8Array(keys.sigPublicKey)),
  kem: Base64Url.encode(new Uint8Array(keys.kemPublicKey)),
});

/** Nitro passes whole `ArrayBuffer`s, so a view sends only its own bytes. */
export const exactBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.slice().buffer as ArrayBuffer);

const view = (buffer: ArrayBuffer): Bytes => new Uint8Array(buffer);

/** Signaling crypto in the native library: private keys stay in native slots, never in JS. */
export const makeNativeRtcCrypto = (rtc: F10Rtc): RtcCryptoService => ({
  digest: async (algorithm, data) => view(await rtc.digest(algorithm, exactBuffer(data))),
  generateKeys: async ({ extractable }) => {
    if (extractable) {
      throw new RtcCryptoDefect({ message: "Native RTC keys can't be extractable" });
    }
    const keys = await rtc.generateKeys();
    const key = nativeRtcKey(keys);
    return { sig: key, kem: key, publicKeys: nativePublicKeys(keys) };
  },
  sign: async (key, data) => view(await rtc.sign(nativeKeysOf(key), exactBuffer(data))),
  verify: (signer, signature, data) =>
    rtc.verify(exactBuffer(signer), exactBuffer(data), exactBuffer(signature)),
  seal: async ({ recipientKem, info, psk, plaintext }) => {
    const sealed = await rtc.hpkeSeal(
      exactBuffer(recipientKem),
      exactBuffer(info),
      psk?.key,
      psk?.id,
      exactBuffer(plaintext),
    );
    return { enc: view(sealed.enc), ct: view(sealed.ciphertext) };
  },
  open: async ({ key, enc, info, psk, ct }) =>
    view(
      await rtc.hpkeOpen(
        nativeKeysOf(key),
        exactBuffer(enc),
        exactBuffer(info),
        psk?.key,
        psk?.id,
        exactBuffer(ct),
      ),
    ),
});
