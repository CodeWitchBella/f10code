// The browser of a guest link: pairs with the link's environment, dials it as a guest, and sends the
// guest routes' requests over the one "http" channel a guest gets. Apart from the connection
// runtime on purpose: what a guest link opens is never one of the user's environments.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { RtcEnvironmentPins } from "@t3tools/contracts/rtc";
import type { RtcPairingLinkParse } from "@t3tools/shared/rtc/pairingLink";
import type { RtcKeys } from "@t3tools/shared/rtc/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { dial, generateKeys, pair, RTC_SOCKET_OPEN_TIMEOUT, RtcDialError } from "./dialer.ts";
import { makeRtcHttpExecutor } from "./httpExecutor.ts";
import { requestBody } from "./httpLink.ts";
import type { RtcPeer } from "./peer.ts";

export { RtcDialError };
export const isRtcDialError = Schema.is(RtcDialError);

export type GuestLink = Extract<RtcPairingLinkParse, { readonly _tag: "Guest" }>;

const QUERY = `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
/** Together, what the environment's server lets one guest connection keep open. */
const ORDINARY_REQUESTS = 14;
/** The thread's stream, and whether the connection still answers. */
const URGENT_REQUESTS = 2;

const withinOpenTimeout = <A, E, R>(dialing: Effect.Effect<A, E, R>) =>
  dialing.pipe(
    Effect.timeoutOrElse({
      duration: RTC_SOCKET_OPEN_TIMEOUT,
      orElse: () => Effect.fail(new RtcDialError({ reason: "peer_failed" })),
    }),
  );

/** Enters the link with fresh keys. No label: a guest gives its name later, once for its browsers. */
export const joinGuestLink = Effect.fn("RtcGuest.join")(function* (link: GuestLink) {
  const keys = yield* generateKeys;
  return yield* pair({ link, keys, query: QUERY, guest: true });
}, withinOpenTimeout);

/** A refusal of a guest route, or of the environment's gateway for a guest whose access ended. */
export class GuestRequestError extends Schema.TaggedError<GuestRequestError>()(
  "GuestRequestError",
  {
    status: Schema.Int,
    /** The route's own reason; `session_revoked` from the server in front of the routes. */
    reason: Schema.NullOr(Schema.String),
    /** What the server says, for the guest to read. */
    message: Schema.String,
  },
) {}

export const isGuestRequestError = Schema.is(GuestRequestError);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    reason: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
);

const refusalOf = async (response: Response) => {
  const body = Option.getOrUndefined(
    decodeRefusal(await response.json().catch((): unknown => undefined)),
  );
  return new GuestRequestError({
    status: response.status,
    reason: body?.reason ?? body?.code ?? null,
    message: body?.message ?? "",
  });
};

export interface GuestRequestInit {
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: FormData | string;
  readonly signal?: AbortSignal;
  /** Doesn't wait behind the page's other requests. */
  readonly urgent?: boolean;
}

export interface GuestConnection {
  /**
   * Resolves to a successful response; rejects with a `GuestRequestError` for any other, and with
   * the channel's own error when it closed first. Requests past the server's cap wait here.
   */
  readonly request: (path: string, init?: GuestRequestInit) => Promise<Response>;
  /** Resolves once the connection is gone, whoever closed it. */
  readonly closed: Promise<void>;
  readonly close: () => void;
}

/** @internal exported for tests */
export const makeGuestConnection = (peer: RtcPeer): GuestConnection => {
  const executor = makeRtcHttpExecutor(peer.channel, {
    maxOpenRequests: ORDINARY_REQUESTS,
    urgentRequests: URGENT_REQUESTS,
  });
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  const close = () => {
    peer.close();
    resolve();
  };
  peer.channel.addEventListener("close", close);
  peer.onFailed(close);
  // It can close while the dial still checks the certificate, before anyone listened.
  if (peer.channel.readyState !== "open") close();
  return {
    request: async (path, init) => {
      const headers = new Headers(init?.headers);
      const body = await requestBody(init?.body, headers);
      if (body !== undefined) {
        headers.set(
          "content-length",
          String(body instanceof Uint8Array ? body.byteLength : body.size),
        );
      }
      const response = await executor.request({
        method: init?.method ?? "GET",
        path,
        headers,
        body,
        signal: init?.signal,
        urgent: init?.urgent,
      });
      if (response.ok) return response;
      throw await refusalOf(response);
    },
    closed,
    close,
  };
};

/** Dials the environment a guest link joined, with the keys it joined with. */
export const connectGuest = (input: {
  readonly environmentId: EnvironmentId;
  readonly pins: RtcEnvironmentPins;
  readonly keys: RtcKeys;
  readonly saveStun: (stun: string | undefined) => Effect.Effect<void>;
}) =>
  dial({ ...input, query: QUERY, guest: true }).pipe(
    withinOpenTimeout,
    Effect.map(makeGuestConnection),
  );

/**
 * The `data` of each server-sent event, until the body ends or fails. `onReceived` is called for
 * whatever arrives, parts of an event and heartbeats included.
 */
export async function* readServerSentData(
  response: Response,
  onReceived?: (text: string) => void,
): AsyncGenerator<string> {
  if (response.body === null) return;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onReceived?.(value);
      const events = (buffered + value).split("\n\n");
      buffered = events.pop()!;
      for (const event of events) {
        const data = event
          .split("\n")
          .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).replace(/^ /, "")] : []));
        if (data.length > 0) yield data.join("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
