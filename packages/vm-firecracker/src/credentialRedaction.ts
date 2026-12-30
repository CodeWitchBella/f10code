// oxlint-disable effecttsgo/node-builtin-import -- the proxy works on Node's HTTP headers.
/**
 * Keeps a credential the proxy added out of the response headers a VM gets. Some hosts send request
 * headers back in theirs (a request id, an allowed origin), and the guest picks the request.
 */
import type * as NodeHttp from "node:http";

interface CredentialHeader {
  readonly name: string;
  readonly value: string;
}

/** What the guest sent of a request, which a host may repeat in its answer. */
export interface GuestRequestParts {
  readonly path: string;
  /** As sent on, without the credential. */
  readonly headers: NodeHttp.OutgoingHttpHeaders;
  /** The body, or its start. */
  readonly body: Buffer;
}

const REMOVED = "[removed by T3 Code]";
// A shorter secret is part of ordinary words and numbers, so it counts only as a whole value.
const MIN_PART_LENGTH = 8;
// A host can decode what it was sent before it repeats it, so the request is read deeper.
const ANSWER_DECODINGS = 2;
const REQUEST_DECODINGS = 5;

/** Texts that hosts take for the same, in a URL above all, become equal. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replaceAll("+", " ")
    // URL parsers drop control characters.
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/\/{2,}/gu, "/");

/** `text` as it is and percent-decoded up to `decodings` times. Bytes are Latin-1, as Node reads headers. */
function readings(text: string, decodings: number): ReadonlyArray<string> {
  const read = [plain(text)];
  let last = text;
  for (let round = 0; round < decodings; round++) {
    const next = last.replace(/%([0-9a-f]{2})/giu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === last) break;
    read.push(plain(next));
    last = next;
  }
  return read;
}

/** What gives the secret away: as sent and encoded first, then what decoding that shows. */
function secretsOf({ name, value }: CredentialHeader): ReadonlyArray<ReadonlyArray<string>> {
  const sent = value.trim();
  const [, scheme = "", token = ""] =
    name.toLowerCase() === "authorization" ? (/^(\S+)\s+(.+)$/su.exec(sent) ?? []) : [];
  const pair =
    scheme.toLowerCase() === "basic" ? Buffer.from(token, "base64").toString("utf8") : "";
  return [
    [sent, token, pair === "" ? "" : token.replace(/=+$/u, "")],
    [pair, pair.slice(pair.indexOf(":") + 1)],
  ].map((secrets) => [
    ...new Set(
      secrets
        .flatMap((secret) => [secret, Buffer.from(secret, "utf8").toString("latin1")])
        .map((secret) => plain(secret).trim())
        .filter((secret) => secret !== ""),
    ),
  ]);
}

/**
 * `headers` and `statusMessage` without the secret in `credential`. What the guest's own request
 * held stays, or a host that repeats requests would tell it which of its guesses is the secret.
 */
export function withoutReflectedCredential(
  answer: {
    readonly headers: NodeHttp.OutgoingHttpHeaders;
    readonly statusMessage: string | undefined;
  },
  credential: CredentialHeader | undefined,
  request: GuestRequestParts,
) {
  if (credential === undefined) return answer;
  const secrets = secretsOf(credential);
  // Not only once a secret is found: the time it takes would tell too.
  const sent = [
    request.path,
    ...Object.entries(request.headers).flatMap(([name, value]) => [name, String(value)]),
    request.body.toString("latin1"),
  ].flatMap((text) => readings(text, REQUEST_DECODINGS));
  // Whoever knows the encoded secret knows the decoded one, but the other way needs the user name.
  const guestHas = (level: number) =>
    secrets
      .slice(0, level + 1)
      .some((forms) => forms.some((form) => sent.some((text) => text.includes(form))));
  const reveals = (value: string) => {
    const texts = readings(value, ANSWER_DECODINGS);
    return secrets.some(
      (forms, level) =>
        forms.some((form) =>
          texts.some((text) =>
            form.length < MIN_PART_LENGTH ? text.trim() === form : text.includes(form),
          ),
        ) && !guestHas(level),
    );
  };
  const clean = (value: string) => (reveals(value) ? REMOVED : value);
  const headers: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(answer.headers)) {
    if (reveals(name)) continue;
    headers[name] =
      // Node checked that it is the body's length, which the guest needs to read the answer.
      name === "content-length" || value === undefined
        ? value
        : Array.isArray(value)
          ? value.map(clean)
          : clean(String(value));
  }
  return {
    headers,
    statusMessage: answer.statusMessage === undefined ? undefined : clean(answer.statusMessage),
  };
}
