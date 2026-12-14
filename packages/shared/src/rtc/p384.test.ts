import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { compressP384Point, decompressP384Point } from "./p384.ts";

const bytes = (value: string) => Result.getOrThrow(Base64Url.decode(value));
const encode = (value: Option.Option<Uint8Array>) => Option.map(value, Base64Url.encode);

// Exported from a WebCrypto key; its y is even, so it compresses with 0x02. OpenSSL
// (`crypto.ECDH.convertKey`) gives the same compressed form.
const RAW =
  "BNmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQFmPE0e-qJR3doDgOhcJMY8hxobYQWF6CAW12SUC4QIkew1J5YFguPTkLBtcXYN1zg";
const COMPRESSED = "AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA";

const P =
  "fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff";
const point = (prefix: number, xHex: string) =>
  Uint8Array.from([
    prefix,
    ...xHex
      .padStart(96, "0")
      .match(/../g)!
      .map((pair) => parseInt(pair, 16)),
  ]);

describe("P-384 point compression", () => {
  it("compresses and decompresses a fixed vector", () => {
    assert.deepStrictEqual(encode(compressP384Point(bytes(RAW))), Option.some(COMPRESSED));
    assert.deepStrictEqual(encode(decompressP384Point(bytes(COMPRESSED))), Option.some(RAW));
  });

  it.effect("round-trips fresh keys of both parities, and WebCrypto imports the result", () =>
    Effect.gen(function* () {
      const parities = new Set<number>();
      for (let index = 0; index < 16; index++) {
        const raw = yield* Effect.promise(async () => {
          const pair = await crypto.subtle.generateKey(
            { name: "ECDSA", namedCurve: "P-384" },
            true,
            ["sign", "verify"],
          );
          return new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
        });
        const compressed = Option.getOrThrow(compressP384Point(raw));
        parities.add(compressed[0]!);
        const restored = Option.getOrThrow(decompressP384Point(compressed));
        assert.deepStrictEqual(restored, raw);
        yield* Effect.promise(() =>
          crypto.subtle.importKey("raw", restored, { name: "ECDSA", namedCurve: "P-384" }, false, [
            "verify",
          ]),
        );
      }
      assert.strictEqual(parities.size, 2);
    }),
  );

  it("refuses points that are not on the curve or not compressed points", () => {
    const valid = bytes(COMPRESSED);
    const rows: ReadonlyArray<readonly [string, Uint8Array]> = [
      // x³ − 3x + b is not a square for x = 1: no point has this x.
      ["x off the curve", point(0x02, "1")],
      ["x = p", point(0x02, P)],
      ["x > p", point(0x03, "f".repeat(96))],
      ["uncompressed prefix", Uint8Array.from([0x04, ...valid.subarray(1)])],
      ["infinity", Uint8Array.from([0x00])],
      ["short", valid.subarray(0, 48)],
      ["long", Uint8Array.from([...valid, 0])],
    ];
    for (const [name, input] of rows) {
      assert.isTrue(Option.isNone(decompressP384Point(input)), name);
    }
    // x = 0 is on the curve; both parities decompress to the two points with that x.
    const even = Option.getOrThrow(decompressP384Point(point(0x02, "0")));
    const odd = Option.getOrThrow(decompressP384Point(point(0x03, "0")));
    assert.strictEqual(even[96]! & 1, 0);
    assert.strictEqual(odd[96]! & 1, 1);
  });

  it("refuses to compress a point that is not on the curve", () => {
    const raw = bytes(RAW);
    raw[96] = raw[96]! ^ 1;
    assert.isTrue(Option.isNone(compressP384Point(raw)));
  });
});
