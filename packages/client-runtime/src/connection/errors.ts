import type { DpopFailureReason, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { msg } from "gt-i18n";
import type { RemoteEnvironmentAuthError } from "../authorization/remote.ts";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
} from "./model.ts";

export function profileMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(msg`Connection profile ${{ connectionId }} is unavailable.`),
    hop: "device",
  });
}

/** SSH now only pairs, and connecting stays off until the user pairs the saved environment again. */
export function sshPairAgainError(host: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`${{ host }} was saved with an SSH tunnel, which F10 no longer uses. Pair it again.`,
    ),
    hop: "device",
    failureCause: "ssh_pair_again",
  });
}

/** Direct connections are off, so this fails before anything is sent to the saved address. */
export function directPairAgainError(host: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`${{ host }} was saved with a direct connection, which F10 no longer uses. Pair it again.`,
    ),
    hop: "device",
    failureCause: "direct_pair_again",
  });
}

export function directPairingOffError(): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg(
        "F10 only connects end-to-end encrypted, so nothing was sent. On the other machine, create an end-to-end encrypted pairing link in Settings → Sharing & access and use that instead.",
      ),
    ),
    hop: "device",
  });
}

export function credentialMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg`Connection credential ${{ connectionId }} is unavailable.`),
    hop: "device",
  });
}

/** The host itself answered and refused this device's credential, which pairing again fixes. */
export function isHostCredentialRefusal(error: ConnectionAttemptError): boolean {
  return (
    error._tag === "ConnectionBlockedError" &&
    error.hop === "server" &&
    (error.reason === "authentication" || error.reason === "permission") &&
    error.failureCause !== "clock_skew"
  );
}

export function environmentMismatchError(input: {
  readonly expected: EnvironmentId;
  readonly actual: EnvironmentId;
}): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`This address now runs a different T3 Code install (${{ actual: input.actual }}, not ${{ expected: input.expected }}). Remove this connection and add it again.`,
    ),
  });
}

const DPOP_CLOCK_HINT = msg(
  "Hint: Check that automatic date and time is enabled on both devices, then try again.",
);

/** Older servers omit the DPoP category, but newer servers can also omit it for
 * a credential failure that happens after proof verification. */
const DPOP_UNKNOWN_HINT = msg(
  "Hint: Try again. If it still fails, clock skew may be the cause; check that automatic date and time is enabled on both devices.",
);

const DPOP_RETRY_HINT = msg("Hint: Try again. If the problem continues, copy the trace ID.");

function dpopFailureHint(reason: DpopFailureReason | undefined): string {
  if (reason === "time_window") return DPOP_CLOCK_HINT;
  if (reason === undefined) return DPOP_UNKNOWN_HINT;
  return DPOP_RETRY_HINT;
}

function mapEnvironmentAuthInvalidError(
  error: EnvironmentAuthInvalidError,
  dpop: boolean,
): ConnectionBlockedError {
  if (error.reason === "missing_credential") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment did not receive credentials for this request.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "missing_credential",
    });
  }
  if (error.credentialFailureReason === "session_expired") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment session has expired.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "session_expired",
    });
  }
  if (error.credentialFailureReason === "session_revoked") {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The environment session was revoked.")),
      traceId: error.traceId,
      hop: "server",
      failureCause: "session_revoked",
    });
  }
  const failureCause =
    error.dpopFailureReason === "time_window"
      ? ("clock_skew" as const)
      : error.dpopFailureReason !== undefined
        ? ("dpop_proof_rejected" as const)
        : undefined;
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(
      ...(dpop || error.dpopFailureReason !== undefined
        ? [msg("The environment credential is invalid."), dpopFailureHint(error.dpopFailureReason)]
        : [msg("The environment credential is invalid.")]),
    ),
    traceId: error.traceId,
    hop: "server",
    ...(failureCause === undefined ? {} : { failureCause }),
  });
}

export function mapRemoteEnvironmentError(
  error: RemoteEnvironmentAuthError,
): ConnectionAttemptError {
  switch (error._tag) {
    case "EnvironmentAuthInvalidError":
      return mapEnvironmentAuthInvalidError(error, false);
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
      return new ConnectionBlockedError({
        reason: "permission",
        ...translatableDetail(
          msg("The environment credential does not grant the required access."),
        ),
        traceId: error.traceId,
        hop: "server",
      });
    case "EnvironmentRequestInvalidError":
      return new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("The environment rejected the authentication request.")),
        traceId: error.traceId,
        hop: "server",
      });
    case "EnvironmentResourceNotFoundError":
      return new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("The environment endpoint could not be found.")),
        traceId: error.traceId,
        hop: "server",
      });
    case "RemoteEnvironmentAuthTimeoutError":
      return new ConnectionTransientError({
        reason: "timeout",
        ...detailFromError(error),
        hop: "server",
      });
    case "RemoteEnvironmentAuthFetchError":
      return new ConnectionTransientError({
        reason: "network",
        ...detailFromError(error),
        hop: "server",
      });
    case "EnvironmentInternalError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(msg("The environment could not authorize the connection.")),
        traceId: error.traceId,
        hop: "server",
        failureCause: "server_error",
        httpStatus: 500,
      });
    case "RemoteEnvironmentHttpUnavailableError":
      return new ConnectionBlockedError({
        reason: "unsupported",
        ...detailFromError(error),
      });
    case "RemoteEnvironmentAuthInvalidJsonError":
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        ...detailFromError(error),
        hop: "server",
      });
  }
}

/**
 * An older environment server reports a DPoP clock failure as the same generic
 * invalid-credential response as other failures, so keep the compatibility hint
 * cautious when the server omits the category.
 */
export function mapRemoteDpopEnvironmentError(
  error: RemoteEnvironmentAuthError,
): ConnectionAttemptError {
  if (error._tag === "EnvironmentAuthInvalidError") {
    return mapEnvironmentAuthInvalidError(error, true);
  }
  return mapRemoteEnvironmentError(error);
}
