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

const REMOVED = "[removed by T3 Code]";
// A shorter secret is part of ordinary words and numbers, so it counts only as a whole value.
const MIN_PART_LENGTH = 8;

/** The ways a host could write the secret in `header`: as sent, without its scheme, and decoded. */
function writtenForms({ name, value }: CredentialHeader): ReadonlyArray<string> {
  const sent = value.trim();
  const secrets = [sent];
  const [, scheme = "", token = ""] =
    name.toLowerCase() === "authorization" ? (/^(\S+)\s+(.+)$/su.exec(sent) ?? []) : [];
  if (token !== "") secrets.push(token);
  if (scheme.toLowerCase() === "basic") {
    const pair = Buffer.from(token, "base64").toString("utf8");
    secrets.push(token.replace(/=+$/u, ""), pair, pair.slice(pair.indexOf(":") + 1));
  }
  const forms = secrets.flatMap((secret) => [
    secret,
    // Node reads a header's bytes as Latin-1.
    Buffer.from(secret, "utf8").toString("latin1"),
    encodeURIComponent(secret.toWellFormed()),
  ]);
  return [...new Set(forms.map((form) => form.trim().toLowerCase()))].filter((form) => form !== "");
}

/** `headers` and `statusMessage` with each value that holds the secret in `credential` replaced. */
export function withoutReflectedCredential(
  answer: {
    readonly headers: NodeHttp.OutgoingHttpHeaders;
    readonly statusMessage: string | undefined;
  },
  credential: CredentialHeader | undefined,
) {
  if (credential === undefined) return answer;
  const forms = writtenForms(credential);
  const clean = (value: string) => {
    const text = value.trim().toLowerCase();
    return forms.some((form) =>
      form.length < MIN_PART_LENGTH ? text === form : text.includes(form),
    )
      ? REMOVED
      : value;
  };
  const headers: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(answer.headers)) {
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
