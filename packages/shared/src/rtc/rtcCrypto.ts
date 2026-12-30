// The crypto under signaling (protocol.ts). The default is WebCrypto with @hpke/core, which runs
// in Node, Electron and browsers; React Native provides a native provider whose private keys never
// reach JS.
import { Aes256Gcm, CipherSuite, DhkemP384HkdfSha384, HkdfSha384 } from "@hpke/core";
import type { RtcPublicKeys } from "@t3tools/contracts/rtc";
import * as Context from "effect/Context";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

export type Bytes = Uint8Array<ArrayBuffer>;

/** A private key a native provider holds; JS only passes it back. */
export interface RtcNativeKey {
  readonly _tag: "RtcNativeKey";
  readonly handle: unknown;
}

export type RtcPrivateKey = CryptoKeyPair | RtcNativeKey;

export interface RtcKeyMaterial {
  readonly sig: RtcPrivateKey;
  readonly kem: RtcPrivateKey;
  readonly publicKeys: RtcPublicKeys;
}

/** RFC 9180 PSK. */
export interface RtcPsk {
  readonly id: ArrayBuffer;
  readonly key: ArrayBuffer;
}

/** A provider used wrongly (no WebCrypto, a key of another provider): a bug, never a bad message. */
export class RtcCryptoDefect extends Schema.TaggedError<RtcCryptoDefect>()("RtcCryptoDefect", {
  message: Schema.String,
}) {}

/** P-384 ES384 and HPKE DHKEM(P-384, HKDF-SHA384), HKDF-SHA384, AES-256-GCM. */
export interface RtcCryptoService {
  readonly digest: (algorithm: "SHA-256" | "SHA-384", data: Bytes) => Promise<Bytes>;
  /** Public keys are raw uncompressed points, base64url. */
  readonly generateKeys: (options: { readonly extractable: boolean }) => Promise<RtcKeyMaterial>;
  /** IEEE P1363 signature, 96 bytes. */
  readonly sign: (key: RtcPrivateKey, data: Bytes) => Promise<Bytes>;
  /** Rejects when `signer` (a raw public key) isn't a P-384 point; false for a bad signature. */
  readonly verify: (signer: Bytes, signature: Bytes, data: Bytes) => Promise<boolean>;
  /** Base mode, or PSK mode with `psk`. */
  readonly seal: (input: {
    readonly recipientKem: Bytes;
    readonly info: Bytes;
    readonly psk?: RtcPsk | undefined;
    readonly plaintext: Bytes;
  }) => Promise<{ readonly enc: Bytes; readonly ct: Bytes }>;
  readonly open: (input: {
    readonly key: RtcPrivateKey;
    readonly enc: Bytes;
    readonly info: Bytes;
    readonly psk?: RtcPsk | undefined;
    readonly ct: Bytes;
  }) => Promise<Bytes>;
}

export const ECDSA = { name: "ECDSA", namedCurve: "P-384" } as const;
export const ECDH = { name: "ECDH", namedCurve: "P-384" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-384" } as const;

const suite = new CipherSuite({
  kem: new DhkemP384HkdfSha384(),
  kdf: new HkdfSha384(),
  aead: new Aes256Gcm(),
});

const subtle = (): SubtleCrypto => {
  const value = (globalThis as { readonly crypto?: { readonly subtle?: SubtleCrypto } }).crypto
    ?.subtle;
  if (value === undefined) {
    throw new RtcCryptoDefect({
      message: "RTC crypto needs WebCrypto or a native RtcCrypto provider",
    });
  }
  return value;
};

/** The WebCrypto key pair of an `RtcPrivateKey`; a native key here is a wiring bug. */
export const webKeyPair = (key: RtcPrivateKey): CryptoKeyPair => {
  if ("_tag" in key)
    throw new RtcCryptoDefect({ message: "A native RTC key reached the WebCrypto provider" });
  return key;
};

/** @hpke/core takes whole buffers. */
const whole = (bytes: Bytes): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;

const exportRaw = async (key: CryptoKey) =>
  Base64Url.encode(new Uint8Array(await subtle().exportKey("raw", key)));

export const webPublicKeys = async (
  sig: CryptoKeyPair,
  kem: CryptoKeyPair,
): Promise<RtcPublicKeys> => ({
  sig: await exportRaw(sig.publicKey),
  kem: await exportRaw(kem.publicKey),
});

const webRtcCrypto: RtcCryptoService = {
  digest: async (algorithm, data) => new Uint8Array(await subtle().digest(algorithm, data)),
  generateKeys: async ({ extractable }) => {
    const [sig, kem] = await Promise.all([
      subtle().generateKey(ECDSA, extractable, ["sign", "verify"]),
      subtle().generateKey(ECDH, extractable, ["deriveBits"]),
    ]);
    return { sig, kem, publicKeys: await webPublicKeys(sig, kem) };
  },
  sign: async (key, data) =>
    new Uint8Array(await subtle().sign(SIGN, webKeyPair(key).privateKey, data)),
  verify: async (signer, signature, data) => {
    const key = await subtle().importKey("raw", signer, ECDSA, false, ["verify"]);
    return subtle()
      .verify(SIGN, key, signature, data)
      .catch(() => false);
  },
  seal: async ({ recipientKem, info, psk, plaintext }) => {
    const recipientPublicKey = await subtle().importKey("raw", recipientKem, ECDH, true, []);
    const sealed = await suite.seal(
      { recipientPublicKey, info: whole(info), ...(psk === undefined ? {} : { psk }) },
      plaintext,
    );
    return { enc: new Uint8Array(sealed.enc), ct: new Uint8Array(sealed.ct) };
  },
  open: async ({ key, enc, info, psk, ct }) => {
    const recipientKey = webKeyPair(key);
    subtle();
    return new Uint8Array(
      await suite.open(
        { recipientKey, enc: whole(enc), info: whole(info), ...(psk === undefined ? {} : { psk }) },
        whole(ct),
      ),
    );
  },
};

/** Web, desktop and the server use the default; mobile provides its native provider. */
export class RtcCrypto extends Context.Reference<RtcCryptoService>(
  "@t3tools/shared/rtc/RtcCrypto",
  {
    defaultValue: () => webRtcCrypto,
  },
) {}
