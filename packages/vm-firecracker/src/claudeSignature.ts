// oxlint-disable effecttsgo/node-builtin-import -- WebCrypto can't take an OpenPGP key; Node's crypto takes its RSA numbers as a JWK.
/**
 * Checks a Claude release's `manifest.json` against its detached `manifest.json.sig`: an
 * ASCII-armored OpenPGP v4 signature by Anthropic's release key (RSA, PKCS#1 v1.5), as described
 * in https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing.
 */
import * as NodeCrypto from "node:crypto";

/**
 * Anthropic's Claude Code release signing key, verbatim from
 * https://downloads.claude.ai/keys/claude-code.asc. Its fingerprint must be
 * {@link ANTHROPIC_RELEASE_KEY_FINGERPRINT}, the one the page above lists.
 */
export const ANTHROPIC_RELEASE_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBGnK73ABEACnbytJXkjweYrwIr0aLEFRlH+C0nF44KxFc7gQmJ6PjSPMGZAD
dxZcaixU7zZl8WxEpVO0wLmIH8cf2zGOdyuZg1Yaugk1vHb2b8WBhAGCQJdPgB8W
XquedepEYtk56uP/gCoTjJDUZluEGBHnlnuujSJ4orxEdhSykEoAUfJZGEILPpMd
bphFt/Sn+Eb/TxM5jpKPdwnv8AShNF/1mZU1fWTQq9tRKJUakZj04gdaDFElQXak
CtTij+GT6yoYCARSHwGO+PC/Pr6q4tc+D7LRjxSBvUWDoFSmlqb/PJ1hj9D/7I2O
e4XXniAPWMR56KvxHlzOzrNQdJujbJdSkCwh1ZijkSd3y8ayW5WYUTGdRab99NUw
agzlabe/VVF6kzJ0Scn5q3PihB2Y9Bwo0CKnkYk7a7KT77EWv0Kkq+VHmOtqX3a2
hhX+b6a6ve9rzJ1qZYGj+obv/C3Sx1LzUjAfqVy7RJDf2uAoP5t2g8u/TkSpUxhM
VEjZBkSxYZhMyzQM6t8IgkUfnSrIPTHixbDWARZ4beMOBjxyPZK1nP7OOrNR3TkK
JtwLMQAabURCDnL0PjS0iwBTU4jtumBD1XSULyWuoTvMljrpQr1nV1oDyOt0OLqa
KA2McWtd9PdXhC8y2EIg7TmrTlJLfHYbdmkiCYj4J49Q8HWkN/6WE+RTUwARAQAB
tD5BbnRocm9waWMgQ2xhdWRlIENvZGUgUmVsZWFzZSBTaWduaW5nIDxzZWN1cml0
eUBhbnRocm9waWMuY29tPokCUQQTAQoAOxYhBDHd3iTd+rZ59C170rqpKf8afsrO
BQJpyu9wAhsPBQsJCAcCAiICBhUKCQgLAgQWAgMBAh4HAheAAAoJELqpKf8afsrO
l5IP/2I8X1dFy5xYczWB/coIxGjuzS/V6ByZGZZEJsbr04pmuHiFUykJqPGWGQ6q
U0YF5iEwvEkaagS5m7DzhSEf3FM3Cgafax/6d70tar9Vr1D+w6uPfxetu7u/WYJp
aolIsdh5fTrBh9zSM1Njl8FM8wG8CwZQjS33Oa7d8cwRkgdUWbt6LXgz+cTQNuBn
BgW6Ks7oZFI25dfu0ojDR+aDFJg4+4wZoyDLPvJz1SIrJ5WFGs67zsx9SfS3yZnf
XKmBe+f0dUy+GJ2nFZrXFf99+c0dPEHYO8DCeAHZizjkFrdYtUHdDU0YDYEGkLJa
bE+pgcpkHf5EvsZzHsyDbl95W/eh7pcXMbwkN+W4CBYUE9X4uHhqzWaC5yAVRWUA
1BJ9V4LjZfHPLEJt0I3TxzXiEg9/BVeaTYq9RjaxIFo9Nfk158HqJY6SA5jslBlx
Gv/No8u+xVcze2UJyGVfEIUfm92+0UAIkny3+5cuVV0ICzJxXlXj0CnLM9Lt50wE
p3suVwuBEviCbZ08eAH1Ht8gbBdSsiOkIU8CX3v/scwHHx5q0+NBL6xLrQObg13a
tRXBlKObfElkPN3lTUbUnJOW4U8uSjH8VRP+AujKWMDFe7x0zCs+iYY1mTOvbrTS
9n3CmZUmbynZ+E/QWNENpW/pDNZdWFy43PASmML5FHu4m9Sn
=oqMI
-----END PGP PUBLIC KEY BLOCK-----
`;
export const ANTHROPIC_RELEASE_KEY_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE";

const PUBLIC_KEY_TAG = 6;
const SIGNATURE_TAG = 2;
const RSA = 1;
const BINARY_DOCUMENT = 0x00;
const HASHES: Readonly<Record<number, string>> = { 8: "sha256", 9: "sha384", 10: "sha512" };

const dearmor = (armored: string): Uint8Array => {
  const lines = armored.trim().split(/\r?\n/u);
  const blank = lines.indexOf("");
  const end = lines.findIndex((line) => line.startsWith("-----END "));
  if (!lines[0]?.startsWith("-----BEGIN ") || blank < 0 || end < blank) {
    throw new Error("not an armored OpenPGP block");
  }
  const body = lines.slice(blank + 1, end).filter((line) => !line.startsWith("="));
  return Buffer.from(body.join(""), "base64");
};

/** The first packet's tag and body (RFC 9580 section 4.2; no partial lengths). */
const firstPacket = (bytes: Uint8Array) => {
  const header = bytes[0] ?? 0;
  if ((header & 0x80) === 0) throw new Error("not an OpenPGP packet");
  let tag: number;
  let length: number;
  let offset: number;
  if ((header & 0x40) === 0) {
    tag = (header >> 2) & 0x0f;
    const size = [1, 2, 4][header & 0x03];
    if (size === undefined) throw new Error("indeterminate packet length");
    length = 0;
    for (let index = 1; index <= size; index++) length = length * 256 + (bytes[index] ?? 0);
    offset = 1 + size;
  } else {
    tag = header & 0x3f;
    const first = bytes[1] ?? 0;
    if (first < 192) [length, offset] = [first, 2];
    else if (first < 224) [length, offset] = [((first - 192) << 8) + (bytes[2] ?? 0) + 192, 3];
    else if (first === 255) [length, offset] = [Buffer.from(bytes).readUInt32BE(2), 6];
    else throw new Error("partial packet length");
  }
  if (offset + length > bytes.length) throw new Error("truncated packet");
  return { tag, body: bytes.subarray(offset, offset + length) };
};

/** A multiprecision integer at `offset`: its bytes, and where the next field starts. */
const mpi = (bytes: Uint8Array, offset: number) => {
  const bits = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
  const end = offset + 2 + Math.ceil(bits / 8);
  if (end > bytes.length) throw new Error("truncated number");
  return { value: bytes.subarray(offset + 2, end), end };
};

const rsaPublicKey = (armored: string) => {
  const { tag, body } = firstPacket(dearmor(armored));
  if (tag !== PUBLIC_KEY_TAG || body[0] !== 4 || body[5] !== RSA) {
    throw new Error("not a v4 RSA public key");
  }
  const n = mpi(body, 6);
  const e = mpi(body, n.end);
  // RFC 9580 section 5.5.4.2: SHA-1 over 0x99, the two-octet length, and the body.
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  const fingerprint = NodeCrypto.createHash("sha1")
    .update(Buffer.from([0x99]))
    .update(length)
    .update(body)
    .digest("hex")
    .toUpperCase();
  const key = NodeCrypto.createPublicKey({
    key: {
      kty: "RSA",
      n: Buffer.from(n.value).toString("base64url"),
      e: Buffer.from(e.value).toString("base64url"),
    },
    format: "jwk",
  });
  return { key, fingerprint, modulusBytes: n.value.length };
};

let anthropicKey: ReturnType<typeof rsaPublicKey> | undefined;
/** The pinned key, refused unless its fingerprint is Anthropic's published one. */
export const anthropicReleaseKey = () => {
  anthropicKey ??= rsaPublicKey(ANTHROPIC_RELEASE_KEY);
  if (anthropicKey.fingerprint !== ANTHROPIC_RELEASE_KEY_FINGERPRINT) {
    throw new Error("the pinned release key doesn't have Anthropic's fingerprint");
  }
  return anthropicKey;
};

/**
 * Whether `signature` (a `manifest.json.sig`) is the release key's signature over exactly
 * `manifest`. Anything malformed, unsupported, or signed by another key is false.
 */
export const verifyClaudeManifest = (manifest: Uint8Array, signature: string): boolean => {
  try {
    const releaseKey = anthropicReleaseKey();
    const { tag, body } = firstPacket(dearmor(signature));
    if (tag !== SIGNATURE_TAG || body[0] !== 4) return false;
    if (body[1] !== BINARY_DOCUMENT || body[2] !== RSA) return false;
    const hash = HASHES[body[3] ?? 0];
    if (hash === undefined) return false;
    const hashedLength = ((body[4] ?? 0) << 8) | (body[5] ?? 0);
    const unhashedAt = 6 + hashedLength;
    const unhashedLength = ((body[unhashedAt] ?? 0) << 8) | (body[unhashedAt + 1] ?? 0);
    const value = mpi(body, unhashedAt + 2 + unhashedLength + 2).value;
    if (value.length > releaseKey.modulusBytes) return false;
    // RFC 9580 section 5.2.4: the document, the signature's hashed part, then its v4 trailer.
    const trailer = Buffer.alloc(6);
    trailer.writeUInt8(4, 0);
    trailer.writeUInt8(0xff, 1);
    trailer.writeUInt32BE(unhashedAt, 2);
    const signed = Buffer.concat([manifest, body.subarray(0, unhashedAt), trailer]);
    const padded = Buffer.alloc(releaseKey.modulusBytes);
    padded.set(value, releaseKey.modulusBytes - value.length);
    return NodeCrypto.verify(hash, signed, releaseKey.key, padded);
  } catch {
    return false;
  }
};
