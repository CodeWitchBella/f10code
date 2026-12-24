// oxlint-disable effecttsgo/node-builtin-import -- the proxy answers on Node's HTTP response objects.
/** Answers the proxy's routes share. */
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
  response.once("close", () => answer.destroy());
  answer.pipe(response);
};
