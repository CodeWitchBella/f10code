import { canonicalPairingCode } from "@t3tools/shared/rtc/protocol";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

/** Said where a pairing link without its one-time code is opened or pasted. */
export const PAIRING_CODE_HINT = msg(
  "Type the code that was shown next to the link when it was created.",
);

const PAIRING_CODE_MISSING = msg(
  "This pairing link doesn't include its code. Type the code that was shown next to the link when it was created.",
);

const PAIRING_CODE_MALFORMED = msg(
  "That isn't a pairing code. It has 12 letters and digits, and never 0, 1, I or O. Check it for a typo.",
);

/** What a code looks like, for an empty field. */
export const PAIRING_CODE_PLACEHOLDER = "XXXX-XXXX-XXXX";

/** What is wrong with a typed code before anything is sent; null for one worth trying. */
export const pairingCodeProblem = (typed: string) => {
  if (typed.trim() === "") return PAIRING_CODE_MISSING;
  return Option.isNone(canonicalPairingCode(typed)) ? PAIRING_CODE_MALFORMED : null;
};
