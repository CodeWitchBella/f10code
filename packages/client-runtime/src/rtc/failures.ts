import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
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
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`${{ host }} refused the connection: ${{ reason: error.refusal ?? "unknown" }}`,
    ),
    hop: "server",
    failureCause: "rtc_refused",
  });
}

/** What a failed RTC dial means for the connection, in the terms the UI already presents. */
export function rtcDialConnectionError(error: RtcDialError, host: string): ConnectionAttemptError {
  switch (error.reason) {
    case "signaling_unavailable":
      if (error.category === "rate_limited") {
        return new ConnectionTransientError({
          reason: "network",
          ...translatableDetail(msg("ntfy rate limit hit, wait a minute.")),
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
          error.stage === "pairing"
            ? msg`${{ host }} did not answer the pairing link. The link may have expired or been used.`
            : msg`${{ host }} didn't answer. It may be offline, or this device may have been removed.`,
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
        ...translatableDetail(msg`Could not open a direct connection to ${{ host }}.`),
        hop: "server",
        failureCause: "rtc_peer_failed",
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
