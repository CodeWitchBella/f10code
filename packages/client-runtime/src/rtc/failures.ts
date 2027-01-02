import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
} from "../connection/model.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type { RtcDialError } from "./dialer.ts";

export function rtcKeysMissingError(): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(
      msg("This device lost its keys for this environment. Pair it again with a new pairing link."),
    ),
    hop: "device",
    failureCause: "rtc_keys_missing",
  });
}

export function rtcUnsupportedError(): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "unsupported",
    ...translatableDetail(msg("This app cannot open end-to-end encrypted connections.")),
    hop: "device",
  });
}

function refusalError(error: RtcDialError, host: string): ConnectionBlockedError {
  // Blocked, so the supervisor stops dialing until the device pairs again or is removed.
  if (error.refusal === "revoked") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg`This device was removed from ${{ host }}. Pair again.`),
      hop: "server",
      failureCause: "rtc_revoked",
    });
  }
  if (error.refusal === "orchestration_protocol_incompatible") {
    const newerServer = error.srv !== undefined && error.srv.op > ORCHESTRATION_PROTOCOL_VERSION;
    // No self-update offer: updating the server needs HTTP, which this route does not carry.
    return new ConnectionBlockedError({
      reason: "unsupported",
      ...translatableDetail(
        newerServer
          ? msg`This client is not supported by this server. Update your app or use a compatible release to connect to ${{ host }}.`
          : msg`This client requires a newer server. Update T3 Code on ${{ host }} to connect.`,
      ),
      hop: "server",
      failureCause: "rtc_refused",
    });
  }
  if (error.refusal === "state_unsaved") {
    return new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(
        msg(
          "The environment could not save this device, so it isn't paired. Its disk may be full: free up space there, then open the pairing link again.",
        ),
      ),
      hop: "server",
      failureCause: "rtc_refused",
    });
  }
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`${{ host }} refused the connection: ${{ reason: error.refusal ?? "unknown" }}`,
    ),
    hop: "server",
    failureCause: "rtc_refused",
  });
}

/**
 * What a failed RTC dial means for the connection, in the terms the UI already presents.
 * `environment` names the environment a pairing link is for, when this device already knows it.
 * `codeTyped`: someone typed the pairing code. The environment never answers a wrong one, so no
 * answer may mean a typo.
 */
export function rtcDialConnectionError(
  error: RtcDialError,
  host: string,
  environment?: string,
  codeTyped = false,
): ConnectionAttemptError {
  switch (error.reason) {
    case "signaling_unavailable":
      if (error.category === "rate_limited") {
        return new ConnectionTransientError({
          reason: "network",
          ...translatableDetail(msg("ntfy rate limit hit, try again later.")),
          hop: "signaling",
          failureCause: "rtc_signaling_rate_limited",
          ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
        });
      }
      return new ConnectionTransientError({
        reason: "network",
        // A browser sees a rate-limited request it may not read as a plain network failure.
        ...translatableDetail(
          error.httpStatus === undefined
            ? msg`The signaling server for ${{ host }} could not be reached, or is rate-limiting this device.`
            : msg`The signaling server for ${{ host }} could not be reached.`,
        ),
        hop: "signaling",
        failureCause: "rtc_signaling_unavailable",
        ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
      });
    case "no_answer":
      return new ConnectionTransientError({
        reason: "endpoint-unavailable",
        ...translatableDetail(
          error.stage !== "pairing"
            ? msg`${{ host }} didn't answer. It may be offline, or this device may have been removed.`
            : codeTyped
              ? environment === undefined
                ? msg(
                    "The environment did not answer. The code may be wrong: check it and try again. If it's right, the link may have expired or been used.",
                  )
                : msg`${{ environment }} did not answer. The code may be wrong: check it and try again. If it's right, the link may have expired or been used.`
              : environment === undefined
                ? msg`The signaling server ${{ host }} relayed the pairing link, but the environment did not answer. The link may have expired or been used.`
                : msg`The signaling server ${{ host }} relayed the pairing link, but ${{ environment }} did not answer. The link may have expired or been used.`,
        ),
        hop: "server",
        failureCause: "rtc_no_answer",
      });
    case "unverified_answers":
      return new ConnectionTransientError({
        reason: "transport",
        ...translatableDetail(
          msg`Received ${{ count: String(error.rejected ?? 0) }} answers that failed verification.`,
        ),
        hop: "signaling",
        failureCause: error.stale === true ? "clock_skew" : "rtc_unverified_answers",
      });
    case "refused":
      return refusalError(error, host);
    case "peer_failed":
      return new ConnectionTransientError({
        reason: "transport",
        // Browsers report a DTLS fingerprint mismatch as a failed connection, like a dead path.
        ...translatableDetail(
          msg`Could not open the encrypted connection to ${{ host }}. No direct network path worked: the networks may block direct connections, or the connection could not be verified.`,
        ),
        hop: "server",
        failureCause:
          error.withoutStun === true ? "rtc_peer_failed_without_stun" : "rtc_peer_failed",
      });
    case "certificate_mismatch":
      return new ConnectionTransientError({
        reason: "transport",
        ...translatableDetail(
          msg`The certificate ${{ host }} presented does not match its signed answer.`,
        ),
        hop: "server",
        failureCause: "rtc_certificate_mismatch",
      });
    case "certificate_unavailable":
      return new ConnectionBlockedError({
        reason: "unsupported",
        ...translatableDetail(
          msg(
            "The connection's certificate could not be read, so it cannot be verified. Retry; if it keeps failing, update this browser or use the desktop app.",
          ),
        ),
        hop: "device",
      });
    case "dtls_stalled":
      // Transient: a stalled handshake on a lossy path looks the same, and a retry costs little.
      return new ConnectionTransientError({
        reason: "transport",
        ...translatableDetail(
          error.repeated === true
            ? msg(
                "This browser doesn't support the encryption F10 needs (DTLS 1.3). Update it, or use the desktop or mobile app.",
              )
            : msg`Could not finish the encrypted handshake with ${{ host }}. The network may be dropping packets.`,
        ),
        hop: "device",
        ...(error.repeated === true ? { failureCause: "rtc_dtls_unsupported" as const } : {}),
      });
    case "unsupported":
      return rtcUnsupportedError();
    case "offer_too_large":
      return new ConnectionTransientError({
        reason: "transport",
        ...translatableDetail(msg("The connection offer is too large for the signaling server.")),
        hop: "device",
      });
  }
}

/**
 * A rate limit hit while retrying hides why the retries started, so the earlier reason stays
 * beside it until a connection succeeds.
 */
export function keepReasonBeforeRateLimit(
  next: ConnectionAttemptError,
  previous: ConnectionAttemptError | null,
): ConnectionAttemptError {
  if (next.failureCause !== "rtc_signaling_rate_limited" || previous === null) return next;
  // Already carries the reason from before the first rate limit, if there was one.
  if (previous.failureCause === "rtc_signaling_rate_limited") return previous;
  return new ConnectionTransientError({
    reason: "network",
    ...translatableDetail(
      ...(next.i18nMessage ?? [next.detail]),
      msg("Before that:"),
      ...(previous.i18nMessage ?? [previous.detail]),
    ),
    hop: "signaling",
    failureCause: "rtc_signaling_rate_limited",
    ...(next.httpStatus === undefined ? {} : { httpStatus: next.httpStatus }),
  });
}
