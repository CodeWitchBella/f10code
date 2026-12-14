import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { formatRtcPairingLink, parseRtcPairingLink } from "./pairingLink.ts";

const fragment = {
  token: "23456789ABCD",
  kh: "dApuQuvSqwUxPuy5otcAhei-wlzRe7xF1tQ-PqK1T80",
  nt: "https://ntfy.example.com",
  mb: "f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g",
};
const link = Option.getOrThrow(formatRtcPairingLink("https://f10.example.com/app", fragment));

describe("rtc pairing link", () => {
  it("formats a compact link that parses back", () => {
    assert.strictEqual(
      link,
      "https://f10.example.com/app/pair#token=23456789ABCD&kh=dApuQuvSqwUxPuy5otcAhei-wlzRe7xF1tQ-PqK1T80&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g",
    );
    assert.deepStrictEqual(parseRtcPairingLink(link), { _tag: "Valid", fragment });
    // Any origin, an encoded `nt`, and a code typed in groups.
    const pasted = link
      .replace("https://f10.example.com/app", "http://elsewhere")
      .replace("https://ntfy", "https%3A%2F%2Fntfy")
      .replace("23456789ABCD", "2345-6789-abcd");
    assert.deepStrictEqual(parseRtcPairingLink(pasted), { _tag: "Valid", fragment });
  });

  it("never lets an RTC-looking link through as another kind of link", () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ["https://f10.example.com/pair#token=23456789ABCD", "NotRtc"],
      [link.replace(/&kh=[^&]+/, ""), "Invalid"],
      [`${link}&nt=https://evil.example`, "Invalid"],
      [link.replace("token=23456789ABCD", "token=not-a-code"), "Invalid"],
      [link.replace("https://ntfy", "http://ntfy"), "Invalid"],
      [link.replace("f10-in-", "f10-reply-"), "Invalid"],
    ];
    for (const [input, tag] of rows)
      assert.strictEqual(parseRtcPairingLink(input)._tag, tag, input);
    assert.isTrue(Option.isNone(formatRtcPairingLink("http://f10.example.com", fragment)));
  });
});
