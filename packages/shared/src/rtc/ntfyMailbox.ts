// An ntfy topic as a mailbox for opaque RTC signaling frames, on Effect's HttpClient so the server
// (Node client) and browsers (FetchHttpClient) share it. ntfy is untrusted: frames are already
// sealed, and errors never carry topics, URLs or tokens.
import { RtcMailboxTopic, RtcReplyTopic } from "@t3tools/contracts/rtc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Filter from "effect/Filter";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { decodeFrameBody, encodeFrameBody } from "./protocol.ts";

export interface NtfyMailboxConfig {
  readonly baseUrl: string;
  /** The environment's access token; clients publish and subscribe anonymously. */
  readonly token?: Redacted.Redacted<string> | undefined;
}

export interface NtfyFrame {
  readonly topic: string;
  /** ntfy's message id, for dropping duplicates while two subscriptions overlap. */
  readonly id: string;
  readonly frame: Uint8Array;
}

export class NtfyMailboxError extends Schema.TaggedError<NtfyMailboxError>()("NtfyMailboxError", {
  operation: Schema.Literals(["publish", "subscribe"]),
  category: Schema.Literals([
    "unreachable",
    "unauthorized",
    "forbidden",
    "protocol",
    "rate_limited",
  ]),
  httpStatus: Schema.optionalKey(Schema.Int),
}) {
  override get message() {
    return `ntfy ${this.operation} failed: ${this.category}${this.httpStatus === undefined ? "" : ` (${this.httpStatus})`}`;
  }
}

/** ntfy's default keepalive is 45 s; a stream silent for longer than two of them is dead. */
const KEEPALIVE_TIMEOUT = Duration.seconds(100);
const OPEN_TIMEOUT = Duration.seconds(15);
const PUBLISH_TIMEOUT = Duration.seconds(10);
/** Far above any event a 4K body makes; an untrusted server must not grow a line without end. */
const MAX_LINE_CHARS = 16 * 1024;

const isTopic = Schema.is(Schema.Union([RtcMailboxTopic, RtcReplyTopic]));

const NtfyEventJson = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    event: Schema.String,
    topic: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
);
const decodeNtfyEvent = Schema.decodeUnknownOption(NtfyEventJson);

const categoryOf = (status: number): NtfyMailboxError["category"] =>
  status === 401
    ? "unauthorized"
    : status === 403
      ? "forbidden"
      : status === 429
        ? "rate_limited"
        : "protocol";

const failure = (
  operation: NtfyMailboxError["operation"],
  category: NtfyMailboxError["category"],
  httpStatus?: number,
) =>
  new NtfyMailboxError({
    operation,
    category,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  });

const request = (
  config: NtfyMailboxConfig,
  make: (base: string) => HttpClientRequest.HttpClientRequest,
) => {
  const base = config.baseUrl.replace(/\/+$/, "");
  const withAuth = config.token
    ? HttpClientRequest.bearerToken(Redacted.value(config.token))
    : (request: HttpClientRequest.HttpClientRequest) => request;
  return withAuth(make(base));
};

/**
 * A browser's anonymous request stays CORS-simple, with no preflight: ntfy rate limits a preflight
 * like any request but its 429 carries no CORS headers, so the page would see only a network error.
 * So no custom headers, trace headers included.
 */
const execute = <R>(
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, R>,
  operation: NtfyMailboxError["operation"],
  httpRequest: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientResponse.HttpClientResponse, NtfyMailboxError, R> =>
  client.execute(httpRequest).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    // Transport errors quote the URL, and a mailbox topic is a secret.
    Effect.mapError(() => failure(operation, "unreachable")),
    Effect.filterOrElse(
      (response) => response.status >= 200 && response.status < 300,
      (response) => Effect.fail(failure(operation, categoryOf(response.status), response.status)),
    ),
  );

/** Fails a text stream once a line outgrows `MAX_LINE_CHARS`, before it is buffered whole. */
const splitBoundedLines = <E, R>(
  text: Stream.Stream<string, E, R>,
): Stream.Stream<string, E | NtfyMailboxError, R> =>
  Stream.suspend(() => {
    let partial = 0;
    const tooLong = failure("subscribe", "protocol");
    return text.pipe(
      Stream.mapEffect((chunk) => {
        const lastBreak = chunk.lastIndexOf("\n");
        partial = lastBreak === -1 ? partial + chunk.length : chunk.length - lastBreak - 1;
        return partial > MAX_LINE_CHARS ? Effect.fail(tooLong) : Effect.succeed(chunk);
      }),
      Stream.splitLines,
      Stream.mapEffect((line) =>
        line.length > MAX_LINE_CHARS ? Effect.fail(tooLong) : Effect.succeed(line),
      ),
    );
  });

const checkTopics = (operation: NtfyMailboxError["operation"], topics: ReadonlyArray<string>) =>
  topics.length > 0 && topics.every(isTopic)
    ? Effect.void
    : Effect.fail(failure(operation, "protocol"));

/**
 * Publishes one frame. `keep` lets ntfy hold it for an environment that starts reading a little
 * later; only for offers, nothing else is worth reading late. ntfy reads `cache` and `firebase`
 * from the query as it does from its headers.
 * @public
 */
export const publish = Effect.fn("NtfyMailbox.publish")(function* (
  config: NtfyMailboxConfig,
  topic: string,
  frame: Uint8Array,
  options?: { readonly keep?: boolean },
) {
  yield* checkTopics("publish", [topic]);
  const body = yield* encodeFrameBody(frame);
  const client = yield* HttpClient.HttpClient;
  const httpRequest = request(config, (base) =>
    HttpClientRequest.post(`${base}/${topic}`).pipe(
      HttpClientRequest.setUrlParams({
        ...(options?.keep === true ? {} : { cache: "no" }),
        firebase: "no",
      }),
      HttpClientRequest.bodyText(body, "text/plain"),
    ),
  );
  const send = execute(client, "publish", httpRequest);
  yield* send.pipe(
    // Under load ntfy's in-memory store sometimes fails to keep a message (500). Once more is
    // enough for that, and no burst when the server is down.
    Effect.catchIf(
      (error) => (error.httpStatus ?? 0) >= 500,
      () =>
        Effect.flatMap(Random.nextIntBetween(500, 1_500), (delay) =>
          Effect.andThen(Effect.sleep(delay), send),
        ),
    ),
    Effect.timeoutOrElse({
      duration: PUBLISH_TIMEOUT,
      orElse: () => Effect.fail(failure("publish", "unreachable")),
    }),
  );
});

/**
 * One ntfy JSON stream over several topics. Succeeds on ntfy's `open` event, so a reply published
 * afterwards can't be missed; the stream lives in the caller's scope and fails with `unreachable`
 * when the connection drops or goes silent past the keepalive watchdog.
 * @public
 */
export const subscribe = Effect.fn("NtfyMailbox.subscribe")(function* (
  config: NtfyMailboxConfig,
  topics: ReadonlyArray<string>,
) {
  yield* checkTopics("subscribe", topics);
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const dropped = failure("subscribe", "unreachable");
  const opened = Effect.gen(function* () {
    const response = yield* execute(
      client,
      "subscribe",
      request(config, (base) => HttpClientRequest.get(`${base}/${topics.join(",")}/json`)),
    );
    const events = response.stream.pipe(
      Stream.mapError(() => dropped),
      Stream.decodeText,
      splitBoundedLines,
      // Any line, keepalives included, proves the connection is alive.
      Stream.timeout(KEEPALIVE_TIMEOUT),
      Stream.filterMap(Filter.fromPredicateOption(decodeNtfyEvent)),
    );
    const [first, rest] = yield* Stream.peel(events, Sink.head());
    if (Option.isNone(first) || first.value.event !== "open") {
      return yield* failure("subscribe", "protocol");
    }
    return rest;
  });
  const rest = yield* opened.pipe(
    Effect.timeoutOrElse({
      duration: OPEN_TIMEOUT,
      orElse: () => Effect.fail(failure("subscribe", "unreachable")),
    }),
  );
  const subscribed = new Set(topics);
  return rest.pipe(
    Stream.filterMap(
      Filter.fromPredicateOption((event): Option.Option<NtfyFrame> =>
        event.event === "message" &&
        event.topic !== undefined &&
        subscribed.has(event.topic) &&
        event.message !== undefined
          ? Option.map(decodeFrameBody(event.message), (frame) => ({
              topic: event.topic!,
              id: event.id,
              frame,
            }))
          : Option.none(),
      ),
    ),
    Stream.concat(Stream.fail(dropped)),
  );
});

export type NtfySubscriptionEvent =
  | { readonly _tag: "Open" }
  | { readonly _tag: "Frame"; readonly frame: NtfyFrame }
  /** The stream failed; the next attempt starts after `delay`. */
  | {
      readonly _tag: "Retrying";
      readonly error: NtfyMailboxError;
      readonly delay: Duration.Duration;
    };

const MAX_RETRY_DELAY = Duration.seconds(30);
const retryDelay = (attempt: number) =>
  Duration.min(Duration.seconds(2 ** Math.min(attempt, 5)), MAX_RETRY_DELAY);

/**
 * `subscribe`, reconnecting forever with capped exponential backoff (reset after each `Open`).
 * Emits `Open` on every (re)connect so the caller can report status or swap subscriptions.
 * @public
 */
export const subscribeWithRetry = (
  config: NtfyMailboxConfig,
  topics: ReadonlyArray<string>,
): Stream.Stream<NtfySubscriptionEvent, never, HttpClient.HttpClient> =>
  Stream.suspend(() => {
    let attempt = 0;
    const session = Stream.unwrap(
      Effect.map(subscribe(config, topics), (frames) =>
        Stream.succeed<NtfySubscriptionEvent>({ _tag: "Open" }).pipe(
          Stream.tap(() => Effect.sync(() => (attempt = 0))),
          Stream.concat(
            Stream.map(frames, (frame): NtfySubscriptionEvent => ({ _tag: "Frame", frame })),
          ),
        ),
      ),
    ).pipe(
      Stream.catch((error) => {
        const delay = retryDelay(attempt);
        attempt += 1;
        return Stream.succeed<NtfySubscriptionEvent>({ _tag: "Retrying", error, delay }).pipe(
          Stream.concat(Stream.drain(Stream.fromEffect(Effect.sleep(delay)))),
        );
      }),
    );
    return Stream.repeat(session, Schedule.forever);
  });
