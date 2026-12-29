import { hostedWebAppUrl } from "@t3tools/shared/distribution";
import { isRtcPairingLink, readHostedPairingRequest } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

/** Another app can claim a link scheme, so encrypted pairing never arrives through `f10code://`. */
export const ENCRYPTED_PAIRING_LINK_SCAN_ONLY = msg(
  "Scan the QR code or paste the link in the app.",
);

export const INVALID_ENCRYPTED_PAIRING_LINK = msg(
  "This end-to-end encrypted pairing link is incomplete or damaged. Copy the whole link again.",
);

export const NEEDS_ENCRYPTED_PAIRING_LINK = msg(
  "F10 only connects end-to-end encrypted. On the other machine, open Settings → Sharing & access, create an end-to-end encrypted pairing link, then scan or paste it here.",
);

const HOSTED_WEB_APP_ORIGINS: ReadonlyArray<string> = [
  hostedWebAppUrl("latest"),
  hostedWebAppUrl("nightly"),
];

/**
 * Whether `url` is the pairing page of a web app we host, the only web links this app opens.
 * Android verifies with those hosts that they are this app's, so no other app can take them as it
 * could a scheme. Stricter than the intent filter in app.config.ts, which ignores a port or user
 * info and decodes the path, and which an app that starts this one by name skips.
 */
export function isPairingWebLink(url: string): boolean {
  try {
    const { origin, username, password, pathname } = new URL(url);
    return (
      HOSTED_WEB_APP_ORIGINS.includes(origin) &&
      username === "" &&
      password === "" &&
      pathname === "/pair"
    );
  } catch {
    return false;
  }
}

function isIpLiteral(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;

    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Scanned QR code did not contain a pairing URL.")];
  }
}

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  // Unchanged, so pairing refuses it rather than sending the code to the web app's server.
  if (!c || isRtcPairingLink(h)) return h;

  try {
    const url = new URL(h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = new URLSearchParams([["token", c]]).toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

export type PairingFields = {
  readonly host: string;
  readonly code: string;
  /** An end-to-end encrypted link: never split into host and code, which would drop its keys. */
  readonly encrypted: boolean;
};

export function parsePairingUrl(url: string): PairingFields {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "", encrypted: false };
  if (isRtcPairingLink(trimmed)) return { host: "", code: "", encrypted: true };

  try {
    const parsed = new URL(trimmed);
    const hostedPairingRequest = readHostedPairingRequest(parsed);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host.replace(/\/$/, ""),
        code: hostedPairingRequest.token,
        encrypted: false,
      };
    }

    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const hashToken = hashParams.get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";

    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code, encrypted: false };
  } catch {
    return { host: trimmed, code: "", encrypted: false };
  }
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }

  return trimmed;
}
