// Hermes has no `crypto.getRandomValues`, which RTC signaling ids (`randomId`) need. Added onto the
// existing `crypto` object, never replacing it and never adding `subtle`: RTC crypto without a
// native provider must still fail loudly instead of running half-polyfilled WebCrypto.
import { getRandomValues } from "expo-crypto";

const target = globalThis as { crypto?: { getRandomValues?: unknown } };
if (typeof target.crypto?.getRandomValues !== "function") {
  if (target.crypto === undefined) target.crypto = { getRandomValues };
  else target.crypto.getRandomValues = getRandomValues;
}
