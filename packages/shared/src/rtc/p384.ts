// SEC 1 point compression for P-384 public keys, so a pairing link can carry both environment keys.
// WebCrypto only imports uncompressed points, hence the decompression here.
import * as Option from "effect/Option";

const COORDINATE_BYTES = 48;
export const P384_COMPRESSED_BYTES = 1 + COORDINATE_BYTES;
export const P384_UNCOMPRESSED_BYTES = 1 + 2 * COORDINATE_BYTES;

const P = BigInt(
  "0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff",
);
const B = BigInt(
  "0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef",
);
// p ≡ 3 (mod 4), so a square root of r is r^((p + 1) / 4).
const SQRT_EXPONENT = (P + 1n) / 4n;

const mod = (value: bigint) => ((value % P) + P) % P;

const modPow = (base: bigint, exponent: bigint) => {
  let result = 1n;
  let factor = mod(base);
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) result = (result * factor) % P;
    factor = (factor * factor) % P;
  }
  return result;
};

/** y² = x³ − 3x + b */
const curveRhs = (x: bigint) => mod(x * x * x - 3n * x + B);

const toBigInt = (bytes: Uint8Array) =>
  bytes.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);

const toBytes = (value: bigint) => {
  const out = new Uint8Array(COORDINATE_BYTES);
  for (let index = COORDINATE_BYTES - 1, rest = value; index >= 0; index--, rest >>= 8n) {
    out[index] = Number(rest & 0xffn);
  }
  return out;
};

/** `0x04 ‖ x ‖ y` → `0x02|0x03 ‖ x`, or none if it isn't an uncompressed point on the curve. */
export const compressP384Point = (raw: Uint8Array): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (raw.length !== P384_UNCOMPRESSED_BYTES || raw[0] !== 0x04) return Option.none();
  const x = toBigInt(raw.subarray(1, 1 + COORDINATE_BYTES));
  const y = toBigInt(raw.subarray(1 + COORDINATE_BYTES));
  if (x >= P || y >= P || mod(y * y) !== curveRhs(x)) return Option.none();
  const out = new Uint8Array(P384_COMPRESSED_BYTES);
  out[0] = y & 1n ? 0x03 : 0x02;
  out.set(raw.subarray(1, 1 + COORDINATE_BYTES), 1);
  return Option.some(out);
};

/**
 * `0x02|0x03 ‖ x` → `0x04 ‖ x ‖ y`, or none unless x < p and x³ − 3x + b is a square (the point is
 * on the curve). P-384 has cofactor 1, so every such point is in the prime-order group; the point
 * at infinity has no compressed form.
 */
export const decompressP384Point = (
  compressed: Uint8Array,
): Option.Option<Uint8Array<ArrayBuffer>> => {
  const prefix = compressed[0];
  if (compressed.length !== P384_COMPRESSED_BYTES || (prefix !== 0x02 && prefix !== 0x03)) {
    return Option.none();
  }
  const x = toBigInt(compressed.subarray(1));
  if (x >= P) return Option.none();
  const rhs = curveRhs(x);
  let y = modPow(rhs, SQRT_EXPONENT);
  if ((y * y) % P !== rhs) return Option.none();
  if ((y & 1n) !== BigInt(prefix & 1)) y = mod(-y);
  const out = new Uint8Array(P384_UNCOMPRESSED_BYTES);
  out[0] = 0x04;
  out.set(compressed.subarray(1), 1);
  out.set(toBytes(y), 1 + COORDINATE_BYTES);
  return Option.some(out);
};
