import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { httpByteRange } from "../httpConditional.ts";
import * as VmWorkspaceFiles from "../vm/VmWorkspaceFiles.ts";

/** What one guest command reads, and so what the server holds of a file for one response. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * A guest file's bytes, read in chunks as the client takes them. Each chunk is a guest command of
 * its own, so a paused video or a stalled client holds no process, and no VM awake. Each checks
 * the thread, its VM, the file's revision and the URL's expiry again; past that a player offers a
 * retry, which asks for a new URL.
 */
export const vmFileResponse = Effect.fn("VmFileResponse.vmFileResponse")(function* (
  asset: {
    readonly threadId: ThreadId;
    readonly guestPath: string;
    readonly size: number;
    readonly revision: string;
    /** From `vmFilePreviewMimeType`. */
    readonly mimeType: string;
    readonly expiresAt: number;
  },
  request: Pick<HttpServerRequest.HttpServerRequest, "method" | "headers">,
) {
  const vmFiles = yield* VmWorkspaceFiles.VmWorkspaceFiles;
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const isHead = request.method === "HEAD";
  // Without a validator to compare, `If-Range` gets the whole file.
  const range =
    !isHead && request.headers.range !== undefined && request.headers["if-range"] === undefined
      ? httpByteRange(request.headers.range, BigInt(asset.size))
      : null;
  if (range?._tag === "Unsatisfiable") {
    return HttpServerResponse.empty({
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${asset.size}` },
    });
  }
  const start = range === null ? 0 : Number(range.offset);
  const length = range === null ? asset.size : Number(range.bytesToRead);
  const end = start + length;
  const read = (offset: number, bytes: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.filterOrFail((now) => now < asset.expiresAt),
      Effect.andThen(
        vmFiles.readFileRange(asset.threadId, {
          path: asset.guestPath,
          offset,
          length: Math.min(CHUNK_BYTES, bytes),
          revision: asset.revision,
        }),
      ),
      // A guest that now says the file is shorter would answer with nothing, forever.
      Effect.filterOrFail((chunk) => chunk.size === asset.size),
      Effect.map((chunk) => chunk.bytes),
    );

  // For the request's scope, which lasts until the body has been sent or its client has gone.
  if (Option.isNone(yield* Effect.option(vmFiles.holdOpenFile(asset.threadId)))) {
    return HttpServerResponse.empty({ status: 503, headers: { ...headers, "Retry-After": "5" } });
  }
  const first = yield* read(start, isHead ? 0 : length).pipe(Effect.option);
  if (Option.isNone(first)) {
    return HttpServerResponse.text("Not Found", { status: 404, headers });
  }
  headers["Content-Type"] = asset.mimeType;
  headers["Accept-Ranges"] = "bytes";
  headers["Content-Length"] = String(length);
  if (range !== null) headers["Content-Range"] = range.contentRange;
  const body = isHead
    ? Stream.empty
    : Stream.make(first.value).pipe(
        Stream.concat(
          Stream.paginate(start + first.value.length, (offset) =>
            offset >= end
              ? Effect.succeed([[], Option.none<number>()] as const)
              : read(offset, end - offset).pipe(
                  Effect.map((bytes) => [[bytes], Option.some(offset + bytes.length)] as const),
                ),
          ),
        ),
      );
  return HttpServerResponse.stream(body, { status: range === null ? 200 : 206, headers });
});
