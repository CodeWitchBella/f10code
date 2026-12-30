// oxlint-disable effecttsgo/node-builtin-import -- the proxy answers on Node's HTTP response objects.
/** What the proxy's routes share. */
import type * as NodeHttp from "node:http";

import * as Effect from "effect/Effect";

/** A plain-text answer that closes the connection; a reset when the headers already went out. */
export const answerText = (response: NodeHttp.ServerResponse, status: number, text: string) =>
  Effect.sync(() => {
    if (response.headersSent) return void response.destroy();
    response.shouldKeepAlive = false;
    response.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    response.end(text);
  });

/** Streams an upstream answer to the guest. */
export const pipeUpstream = (
  answer: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) => {
  // Without these, a reset mid-stream on either side is an uncaught error in the server.
  answer.on("error", () => response.destroy());
  // A guest that left before the answer came has closed already.
  if (response.destroyed) return void answer.destroy();
  response.once("close", () => answer.destroy());
  answer.pipe(response);
};

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
// Besides hop-by-hop headers: the guest's own (placeholder) auth, its cookies, and what Node sets.
export const GUEST_REQUEST_HEADERS = [
  "authorization",
  "x-api-key",
  "cookie",
  "host",
  "content-length",
];

export const withoutHopByHop = (
  headers: NodeHttp.IncomingHttpHeaders,
  also: ReadonlyArray<string> = [],
): NodeHttp.OutgoingHttpHeaders => {
  const connection = headers.connection ?? "";
  const dropped = new Set([
    ...HOP_BY_HOP_HEADERS,
    ...also,
    ...connection
      .split(",")
      .map((name) => name.trim().toLowerCase())
      // Without its length, the host would read a body that is passed on as a new request.
      .filter((name) => name !== "content-length"),
  ]);
  const kept: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !dropped.has(name)) kept[name] = value;
  }
  return kept;
};

/** The whole request body, or undefined once it passes `limit`. */
export const readBody = (request: NodeHttp.IncomingMessage, limit: number) =>
  Effect.callback<Buffer<ArrayBuffer> | undefined>((resume) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.removeAllListeners("data");
        resume(Effect.undefined);
      } else chunks.push(chunk);
    });
    request.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))));
    request.on("error", () => resume(Effect.undefined));
  });

// How much of a request's body is compared with the answer's headers.
export const MAX_COMPARED_BODY_BYTES = 64 * 1024;
