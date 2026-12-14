// Checks a ntfy server against what end-to-end encrypted signaling relies on: the ACLs, the body
// limit and no message cache. ntfy's config is not trusted; the effective behavior is tested.
// ntfy's per-IP budget is shared with the environment's own signaling, so the run uses two
// topics and seven requests, and stops at the first 429.
import {
  type RtcSignalingCheck,
  type RtcSignalingCheckId,
  RtcSignalingError,
  type RtcTopicPrefix,
} from "@t3tools/contracts";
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
const CHECK_IDS: ReadonlyArray<RtcSignalingCheckId> = [
  "reach",
  "env-subscribe",
  "anon-publish-mailbox",
  "anon-read-reply",
  "env-publish-reply",
  "anon-read-mailbox-denied",
  "anon-publish-reply-denied",
  "body-limit",
  "no-cache",
];

const isNtfyMailboxError = Schema.is(NtfyMailboxError);
const isDenied = (status: number | undefined) => status === 401 || status === 403;
const isOk = (status: number | undefined) => status !== undefined && status >= 200 && status < 300;
const statusOf = (error: unknown) => (isNtfyMailboxError(error) ? error.httpStatus : undefined);

const rateLimited = () =>
  new RtcSignalingError({ reason: "unavailable", category: "rate_limited", httpStatus: 429 });

/** Fails with `rate_limited` on a 429, so the run spends no more of the budget. */
const guard = (status: number | undefined) =>
  status === 429 ? Effect.fail(rateLimited()) : Effect.succeed(status);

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

/** The client reads its reply topic while the environment writes to it. */
const replyDelivery = Effect.fn("signalingChecks.replyDelivery")(function* (input: {
  readonly reader: NtfyMailboxConfig;
  readonly writer: NtfyMailboxConfig;
  readonly topic: string;
}) {
  const frames = yield* subscribe(input.reader, [input.topic]).pipe(Effect.result);
  if (frames._tag === "Failure") {
    yield* guard(frames.failure.httpStatus);
    return { subscribed: false, subscribeStatus: frames.failure.httpStatus } as const;
  }
  const received = yield* Stream.runHead(frames.success).pipe(
    Effect.timeoutOption(DELIVERY_TIMEOUT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none()),
    Effect.forkScoped,
  );
  const published = yield* publish(input.writer, input.topic, PROBE_FRAME).pipe(Effect.result);
  const publishStatus = published._tag === "Failure" ? statusOf(published.failure) : undefined;
  yield* guard(publishStatus);
  return {
    subscribed: true,
    published: published._tag === "Success",
    publishStatus,
    arrived: Option.isSome(yield* Fiber.join(received)),
  } as const;
}, Effect.scoped);

export const runSignalingChecks = Effect.fn("signalingChecks.run")(function* (config: {
  readonly ntfy: NtfyMailboxConfig;
  readonly topicPrefix: RtcTopicPrefix;
  /** The environment's own subscription is open with this configuration. */
  readonly liveSubscription: boolean;
}) {
  const base = config.ntfy.baseUrl.replace(/\/+$/, "");
  const env = config.ntfy;
  const anonymous: NtfyMailboxConfig = { baseUrl: config.ntfy.baseUrl };
  const authorized = (request: HttpClientRequest.HttpClientRequest) =>
    env.token ? HttpClientRequest.bearerToken(request, Redacted.value(env.token)) : request;
  const mailbox = newMailboxTopic(config.topicPrefix);
  const reply = newReplyTopic();
  const checks: Array<RtcSignalingCheck> = [];
  const add = (
    id: RtcSignalingCheckId,
    ok: boolean,
    httpStatus?: number,
    derivedFrom?: RtcSignalingCheck["derivedFrom"],
  ) =>
    checks.push({
      id,
      ok,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(derivedFrom === undefined ? {} : { derivedFrom }),
    });

  // Anyone may write to a mailbox. Unlike a real frame this one asks to be cached, so the
  // environment's poll below catches a server that keeps messages.
  const anonPublish = yield* rawStatus(
    HttpClientRequest.post(`${base}/${mailbox}`).pipe(
      HttpClientRequest.setHeaders({ Firebase: "no" }),
      HttpClientRequest.bodyText("f10-signaling-check", "text/plain"),
    ),
  );
  yield* guard(anonPublish.status);
  if (anonPublish.status === undefined) {
    // Unreachable: every other check would only fail the same way.
    for (const id of CHECK_IDS) add(id, false);
    return checks;
  }
  add("reach", true, undefined, "other-check");
  add("anon-publish-mailbox", isOk(anonPublish.status), anonPublish.status);

  // The environment reads its mailboxes, and nothing published before it read is kept.
  const poll = yield* rawStatus(
    authorized(HttpClientRequest.get(`${base}/${mailbox}/json?poll=1&since=all`)),
    (body) => !body.split("\n").some((line) => line.includes('"event":"message"')),
  );
  yield* guard(poll.status);
  if (config.liveSubscription) add("env-subscribe", true, undefined, "live-subscription");
  else add("env-subscribe", isOk(poll.status), poll.status, "other-check");

  const delivery = yield* replyDelivery({ reader: anonymous, writer: env, topic: reply });
  add(
    "anon-read-reply",
    delivery.subscribed,
    delivery.subscribed ? undefined : delivery.subscribeStatus,
  );
  add(
    "env-publish-reply",
    delivery.subscribed && delivery.published && delivery.arrived,
    delivery.subscribed ? delivery.publishStatus : undefined,
  );

  // Nobody else may read a mailbox or write a reply.
  const readMailbox = yield* rawStatus(HttpClientRequest.get(`${base}/${mailbox}/json?poll=1`));
  yield* guard(readMailbox.status);
  add("anon-read-mailbox-denied", isDenied(readMailbox.status), readMailbox.status);
  const writeReply = yield* publish(anonymous, reply, PROBE_FRAME).pipe(Effect.result);
  const writeDenied = writeReply._tag === "Failure" ? statusOf(writeReply.failure) : undefined;
  yield* guard(writeDenied);
  add("anon-publish-reply-denied", isDenied(writeDenied), writeDenied);

  // A body above the limit must be refused, not turned into an attachment.
  const oversized = yield* rawStatus(
    HttpClientRequest.post(`${base}/${mailbox}`).pipe(
      HttpClientRequest.setHeaders({ Cache: "no", Firebase: "no" }),
      HttpClientRequest.bodyText("A".repeat(NTFY_MAX_BODY_BYTES + 128), "text/plain"),
    ),
  );
  yield* guard(oversized.status);
  // ntfy answers 400 when attachments are off and 413 above the request limit.
  add("body-limit", oversized.status === 400 || oversized.status === 413, oversized.status);

  add("no-cache", isOk(poll.status) && poll.passes, poll.status);
  return checks;
});
