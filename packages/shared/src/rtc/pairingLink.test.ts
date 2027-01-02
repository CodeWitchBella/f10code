import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import {
  formatPairingAppLink,
  formatRtcPairingLink,
  parseRtcPairingLink,
  readPairingAppLink,
  REFUSED_PAIRING_APP_LINK,
  splitRtcPairingLink,
  withPairingCode,
} from "./pairingLink.ts";

const SIG = "AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA";
const KEM = "Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag";
// The same signing key uncompressed: what the client pins and seals to.
const SIG_RAW =
  "BNmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQFmPE0e-qJR3doDgOhcJMY8hxobYQWF6CAW12SUC4QIkew1J5YFguPTkLBtcXYN1zg";
// x = 1 is not the x of any point on P-384.
const OFF_CURVE = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ";

const fragment = {
  token: "23456789ABCD",
  env: EnvironmentId.make("6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f"),
  sig: SIG,
  kem: KEM,
  nt: "https://ntfy.example.com",
  mb: "f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g",
};
const link = Option.getOrThrow(formatRtcPairingLink("https://f10.example.com/app", fragment));
const SHARE = "q83vEjRWeJASNFZ4kBI0Vg";
const guestLink = `${link.replace("/pair#", "/guest#")}&g=${SHARE}`;

describe("rtc pairing link", () => {
  it("formats a compact link that parses back to the pinned keys", () => {
    assert.strictEqual(
      link,
      `https://f10.example.com/app/pair#token=23456789ABCD&env=6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f&sig=${SIG}&kem=${KEM}&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g`,
    );
    const parsed = parseRtcPairingLink(link);
    assert.strictEqual(parsed._tag, "Valid");
    if (parsed._tag !== "Valid") return;
    assert.deepStrictEqual(parsed.fragment, fragment);
    assert.strictEqual(parsed.keys.sig, SIG_RAW);
    assert.strictEqual(parsed.keys.kem.length, 130);
    // Any origin, an encoded `nt`, and a code typed in groups.
    const pasted = link
      .replace("https://f10.example.com/app", "http://elsewhere")
      .replace("https://ntfy", "https%3A%2F%2Fntfy")
      .replace("23456789ABCD", "2345-6789-abcd");
    assert.deepStrictEqual(parseRtcPairingLink(pasted), parsed);
  });

  it("splits the code from the link people share, and pairs again only with both", () => {
    const shared = Option.getOrThrow(splitRtcPairingLink(link));
    assert.strictEqual(shared.link, link.replace("token=23456789ABCD&", ""));
    assert.strictEqual(shared.code, "2345-6789-ABCD");
    const parsed = parseRtcPairingLink(shared.link);
    assert.strictEqual(parsed._tag, "NeedsCode");
    if (parsed._tag !== "NeedsCode") return;
    assert.notProperty(parsed.fragment, "token");
    for (const typed of [shared.code, " 2345 6789 abcd "]) {
      assert.deepStrictEqual(
        Option.getOrThrow(withPairingCode(parsed, typed)),
        parseRtcPairingLink(link),
      );
    }
    assert.isTrue(Option.isNone(withPairingCode(parsed, "2345-6789-ABC1")));
    assert.isTrue(Option.isNone(splitRtcPairingLink(shared.link)));
    assert.isTrue(Option.isNone(splitRtcPairingLink(guestLink)));
  });

  it("opens the desktop app with the code only if the link had it, and refuses what isn't a pairing link", () => {
    const { token: _, ...codeless } = fragment;
    const appLink = formatPairingAppLink(codeless);
    const withCode = formatPairingAppLink(fragment);
    assert.strictEqual(withCode, link.replace("https://f10.example.com/app/", "f10code://"));
    assert.strictEqual(appLink, withCode.replace("token=23456789ABCD&", ""));
    const scheme = "f10code-dev";
    const rows: ReadonlyArray<readonly [string, string | null]> = [
      [appLink, appLink],
      [appLink.replace("pair#", "pair/#"), appLink],
      [withCode, withCode],
      // Nothing else goes on.
      [`${appLink}&pairingUrl=https://evil.example`, appLink],
      [withCode.replace("23456789ABCD", "nope"), REFUSED_PAIRING_APP_LINK],
      [`${withCode}&g=${SHARE}`, REFUSED_PAIRING_APP_LINK],
      [`${appLink}&g=${SHARE}`, REFUSED_PAIRING_APP_LINK],
      [appLink.replace(SIG, OFF_CURVE), REFUSED_PAIRING_APP_LINK],
      ["f10code://pair#token=23456789ABCD", REFUSED_PAIRING_APP_LINK],
      ["f10code://pair", REFUSED_PAIRING_APP_LINK],
      [appLink.replace("pair#", "pair?token=23456789ABCD#"), null],
      ["f10code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc", null],
      [appLink.replace("//pair", "//guest"), null],
      [appLink.replace("pair#", "pair/guest#"), null],
      [appLink.replace("f10code:", "t3code:"), null],
      [appLink.replace("f10code:", `${scheme}:`), null],
      [link, null],
    ];
    for (const [input, expected] of rows)
      assert.strictEqual(readPairingAppLink(input), expected, input);
    assert.strictEqual(
      readPairingAppLink(appLink.replace("f10code:", `${scheme}:`), scheme),
      appLink,
    );
  });

  it("never lets an RTC-looking link through as another kind of link", () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ["https://f10.example.com/pair#token=23456789ABCD", "NotRtc"],
      ...["env", "sig", "kem", "nt", "mb"].map(
        (param) => [link.replace(new RegExp(`&${param}=[^&]+`), ""), "Invalid"] as const,
      ),
      // Only one RTC parameter, as in an old or truncated link.
      ...["env", "sig", "kem", "nt", "mb", "kh"].map(
        (param) =>
          [`https://f10.example.com/pair#token=23456789ABCD&${param}=x`, "Invalid"] as const,
      ),
      [`${link}&kh=dApuQuvSqwUxPuy5otcAhei-wlzRe7xF1tQ-PqK1T80`, "Invalid"],
      [`${link}&nt=https://evil.example`, "Invalid"],
      [link.replace(`sig=${SIG}`, `sig=${OFF_CURVE}`), "Invalid"],
      [link.replace(`kem=${KEM}`, `kem=${OFF_CURVE}`), "Invalid"],
      [link.replace(`sig=${SIG}`, `sig=${SIG_RAW}`), "Invalid"],
      [link.replace("token=23456789ABCD", "token=not-a-code"), "Invalid"],
      // Only a link without the parameter asks for a code.
      [link.replace("token=23456789ABCD", "token="), "Invalid"],
      [`${link}&token=23456789ABCD`, "Invalid"],
      [link.replace("token=23456789ABCD&", "").replace("/pair#", "/guest#"), "Invalid"],
      [guestLink.replace("token=23456789ABCD&", ""), "Invalid"],
      [link.replace("https://ntfy", "http://ntfy"), "Invalid"],
      [link.replace("f10-in-", "f10-reply-"), "Invalid"],
      // A guest link never pairs as an environment, damaged or not.
      [guestLink, "Guest"],
      [guestLink.replace("/guest#", "/pair#"), "Guest"],
      [guestLink.slice(guestLink.indexOf("#")), "Guest"],
      [guestLink.replace(`&g=${SHARE}`, ""), "Invalid"],
      [guestLink.replace(`/guest#`, "/guest/?x=1#").replace(`&g=${SHARE}`, ""), "Invalid"],
      [guestLink.replace(SHARE, "short"), "Invalid"],
      [guestLink.replace(SHARE, ""), "Invalid"],
      [`${guestLink}&g=${SHARE}`, "Invalid"],
      [`https://f10.example.com/guest#token=23456789ABCD&g=${SHARE}`, "Invalid"],
    ];
    for (const [input, tag] of rows)
      assert.strictEqual(parseRtcPairingLink(input)._tag, tag, input);
    assert.isTrue(Option.isNone(formatRtcPairingLink("http://f10.example.com", fragment)));
    assert.isTrue(
      Option.isNone(
        formatRtcPairingLink("https://f10.example.com", { ...fragment, kem: OFF_CURVE }),
      ),
    );
  });
});
