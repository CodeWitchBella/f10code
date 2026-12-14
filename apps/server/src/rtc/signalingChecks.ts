// Checks a ntfy server against what end-to-end encrypted signaling relies on: the ACLs, the body
// limit and no message cache. ntfy's config is not trusted; the effective behavior is tested.
import type { RtcSignalingCheck, RtcSignalingCheckId, RtcTopicPrefix } from "@t3tools/contracts";
import {
  type NtfyMailboxConfig,
  NtfyMailboxError,
  publish,
  subscribe,
} from "@t3tools/shared/rtc/ntfyMailbox";
import { newMailboxTopic, newReplyTopic, NTFY_MAX_BODY_BYTES } from "@t3tools/shared/rtc/protocol";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

const DELIVERY_TIMEOUT = Duration.seconds(5);
const REQUEST_TIMEOUT = Duration.seconds(10);
/** A sealed frame tag plus a few bytes: what a check publishes. */
const PROBE_FRAME = new Uint8Array([0x01, 0x66, 0x31, 0x30]);

const check = (id: RtcSignalingCheckId, ok: boolean, httpStatus?: number): RtcSignalingCheck => ({
  id,
  ok,
  ...(httpStatus === undefined ? {} : { httpStatus }),
});

const isNtfyMailboxError = Schema.is(NtfyMailboxError);
const isDenied = (status: number | undefined) => status === 401 || status === 403;

/** Status of a raw request; transport failures report no status. */
const rawStatus = Effect.fn("signalingChecks.rawStatus")(
  function* (request: HttpClientRequest.HttpClientRequest, read?: (body: string) => boolean) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(request);
    const passes = read === undefined ? true : read(yield* response.text);
    return { status: response.status as number | undefined, passes };
  },
  Effect.timeout(REQUEST_TIMEOUT),
  Effect.orElseSucceed(() => ({ status: undefined, passes: false })),
);

const statusOf = (error: unknown) => (isNtfyMailboxError(error) ? error.httpStatus : undefined);

/** Subscribes, publishes, and reports whether the frame arrived. */
const deliveryCheck = Effect.fn("signalingChecks.delivery")(function* (input: {
  readonly reader: NtfyMailboxConfig;
  readonly writer: NtfyMailboxConfig;
  readonly topic: string;
}) {
  const frames = yield* subscribe(input.reader, [input.topic]).pipe(Effect.result);
  if (frames._tag === "Failure") {
    return { subscribed: false, subscribeStatus: frames.failure.httpStatus } as const;
  }
  const received = yield* Stream.runHead(frames.success).pipe(
    Effect.timeoutOption(DELIVERY_TIMEOUT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none()),
    Effect.forkScoped,
  );
  const published = yield* publish(input.writer, input.topic, PROBE_FRAME).pipe(Effect.result);
  const arrived = Option.isSome(yield* Fiber.join(received));
  return {
    subscribed: true,
    published: published._tag === "Success",
    publishStatus: published._tag === "Failure" ? statusOf(published.failure) : undefined,
    arrived,
  } as const;
});

export const runSignalingChecks = Effect.fn("signalingChecks.run")(function* (config: {
  readonly ntfy: NtfyMailboxConfig;
  readonly topicPrefix: RtcTopicPrefix;
}) {
  const base = config.ntfy.baseUrl.replace(/\/+$/, "");
  const env = config.ntfy;
  const anonymous: NtfyMailboxConfig = { baseUrl: config.ntfy.baseUrl };
  const authorized = (request: HttpClientRequest.HttpClientRequest) =>
    env.token ? HttpClientRequest.bearerToken(request, Redacted.value(env.token)) : request;
  const checks: Array<RtcSignalingCheck> = [];

  const reach = yield* rawStatus(HttpClientRequest.get(`${base}/v1/health`));
  checks.push(check("reach", reach.status !== undefined && reach.status < 300, reach.status));

  // The environment reads its mailboxes; anyone may write to one.
  const mailbox = yield* Effect.scoped(
    deliveryCheck({ reader: env, writer: anonymous, topic: newMailboxTopic(config.topicPrefix) }),
  );
  checks.push(
    check(
      "env-subscribe",
      mailbox.subscribed,
      mailbox.subscribed ? undefined : mailbox.subscribeStatus,
    ),
  );
  checks.push(
    check(
      "anon-publish-mailbox",
      mailbox.subscribed && mailbox.published && mailbox.arrived,
      mailbox.subscribed ? mailbox.publishStatus : undefined,
    ),
  );

  // A client reads its reply topic; the environment writes to it.
  const reply = yield* Effect.scoped(
    deliveryCheck({ reader: anonymous, writer: env, topic: newReplyTopic() }),
  );
  checks.push(
    check(
      "anon-read-reply",
      reply.subscribed,
      reply.subscribed ? undefined : reply.subscribeStatus,
    ),
  );
  checks.push(
    check(
      "env-publish-reply",
      reply.subscribed && reply.published && reply.arrived,
      reply.subscribed ? reply.publishStatus : undefined,
    ),
  );

  // Nobody else may read a mailbox or write a reply.
  const readMailbox = yield* Effect.scoped(
    subscribe(anonymous, [newMailboxTopic(config.topicPrefix)]).pipe(Effect.result),
  );
  const readDenied = readMailbox._tag === "Failure" ? readMailbox.failure.httpStatus : undefined;
  checks.push(check("anon-read-mailbox-denied", isDenied(readDenied), readDenied));
  const writeReply = yield* publish(anonymous, newReplyTopic(), PROBE_FRAME).pipe(Effect.result);
  const writeDenied = writeReply._tag === "Failure" ? statusOf(writeReply.failure) : undefined;
  checks.push(check("anon-publish-reply-denied", isDenied(writeDenied), writeDenied));

  // A body above the limit must be refused, not turned into an attachment.
  const oversized = yield* rawStatus(
    HttpClientRequest.post(`${base}/${newMailboxTopic(config.topicPrefix)}`).pipe(
      HttpClientRequest.setHeaders({ Cache: "no", Firebase: "no" }),
      HttpClientRequest.bodyText("A".repeat(NTFY_MAX_BODY_BYTES + 128), "text/plain"),
    ),
  );
  checks.push(
    check(
      "body-limit",
      // ntfy answers 400 when attachments are off and 413 above the request limit; 429 proves nothing.
      oversized.status === 400 || oversized.status === 413,
      oversized.status,
    ),
  );

  // A message published before anyone subscribed must not be replayed later.
  const uncached = newMailboxTopic(config.topicPrefix);
  yield* publish(anonymous, uncached, PROBE_FRAME).pipe(Effect.ignore);
  const poll = yield* rawStatus(
    authorized(HttpClientRequest.get(`${base}/${uncached}/json?poll=1&since=all`)),
    (body) => !body.split("\n").some((line) => line.includes('"event":"message"')),
  );
  checks.push(
    check("no-cache", poll.status !== undefined && poll.status < 300 && poll.passes, poll.status),
  );
  return checks;
});
