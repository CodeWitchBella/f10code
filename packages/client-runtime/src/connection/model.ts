import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";

import { MarkedText } from "../errors/translatable.ts";
import type { RtcHttpLink } from "../rtc/httpLink.ts";

const ConnectionTargetBase = {
  environmentId: EnvironmentId,
  label: Schema.String,
};

export class PrimaryConnectionTarget extends Schema.TaggedClass<PrimaryConnectionTarget>()(
  "PrimaryConnectionTarget",
  {
    ...ConnectionTargetBase,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
    /** The desktop's own environment behind its f10-gateway, reached over the window's local RTC session. */
    gateway: Schema.optional(Schema.Boolean),
  },
) {}

export class BearerConnectionTarget extends Schema.TaggedClass<BearerConnectionTarget>()(
  "BearerConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export class SshConnectionTarget extends Schema.TaggedClass<SshConnectionTarget>()(
  "SshConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

/** End-to-end encrypted: a WebRTC data channel signaled through the environment's ntfy server. */
export class RtcConnectionTarget extends Schema.TaggedClass<RtcConnectionTarget>()(
  "RtcConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

/**
 * An f10-gateway fronts this environment: it alone grants access (over "f10-auth"), and Node's
 * network exposure does nothing there.
 */
export function isGatewayTarget(target: ConnectionTarget): boolean {
  return (
    target._tag === "RtcConnectionTarget" ||
    (target._tag === "PrimaryConnectionTarget" && target.gateway === true)
  );
}

export const ConnectionTarget = Schema.Union([
  PrimaryConnectionTarget,
  BearerConnectionTarget,
  SshConnectionTarget,
  RtcConnectionTarget,
]);
export type ConnectionTarget = typeof ConnectionTarget.Type;

export const PersistedConnectionTarget = Schema.Union([
  BearerConnectionTarget,
  SshConnectionTarget,
  RtcConnectionTarget,
]);
export type PersistedConnectionTarget = typeof PersistedConnectionTarget.Type;

export type NetworkStatus = "unknown" | "offline" | "online";

export const ConnectionTransientReason = Schema.Literals([
  "network",
  "timeout",
  "transport",
  "endpoint-unavailable",
  "remote-unavailable",
]);
export type ConnectionTransientReason = typeof ConnectionTransientReason.Type;

export const ConnectionBlockedReason = Schema.Literals([
  "authentication",
  "configuration",
  "permission",
  "unsupported",
]);
export type ConnectionBlockedReason = typeof ConnectionBlockedReason.Type;

/**
 * A part of the path to an environment: this device, the ntfy server that signals an RTC route,
 * or T3 Code on the host.
 */
export const ConnectionHop = Schema.Literals(["device", "signaling", "server"]);
export type ConnectionHop = typeof ConnectionHop.Type;

export const ConnectionFailureCause = Schema.Literals([
  "clock_skew",
  "session_expired",
  "session_revoked",
  "missing_credential",
  "dpop_proof_rejected",
  "server_error",
  "rtc_keys_missing",
  "rtc_signaling_unavailable",
  "rtc_signaling_rate_limited",
  "rtc_no_answer",
  "rtc_unverified_answers",
  "rtc_refused",
  "rtc_revoked",
  "rtc_peer_failed",
  /** `rtc_peer_failed` on a dial without a STUN server. */
  "rtc_peer_failed_without_stun",
  "rtc_certificate_mismatch",
  /** Repeated DTLS stalls with ICE up: this browser offers only DTLS 1.2. */
  "rtc_dtls_unsupported",
  /** Saved when F10 still connected through an SSH tunnel. */
  "ssh_pair_again",
  /** Saved when F10 still connected to other machines directly. */
  "direct_pair_again",
]);
export type ConnectionFailureCause = typeof ConnectionFailureCause.Type;

/** The environment was saved in a way F10 no longer connects, so only a new pairing helps. */
export const isRetiredConnectionFailure = (cause: ConnectionFailureCause | undefined): boolean =>
  cause === "ssh_pair_again" || cause === "direct_pair_again";

/** Where and why a failure happened, when the code that saw it knows. See `presentConnectionDiagnosis`. */
const ConnectionFailureFields = {
  hop: Schema.optionalKey(ConnectionHop),
  failureCause: Schema.optionalKey(ConnectionFailureCause),
  httpStatus: Schema.optionalKey(Schema.Number),
};

export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()(
  "ConnectionTransientError",
  {
    reason: ConnectionTransientReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ConnectionBlockedError extends Schema.TaggedError<ConnectionBlockedError>()(
  "ConnectionBlockedError",
  {
    reason: ConnectionBlockedReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,

    serverUpdateRequired: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ConnectionAttemptError = ConnectionTransientError | ConnectionBlockedError;

export const DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;

export type PreparedHttpAuthorization =
  | {
      readonly _tag: "Bearer";
      readonly token: string;
    }
  | {
      readonly _tag: "Dpop";
      readonly accessToken: string;
      readonly expiresAtEpochMs: number;
      readonly directConnection: DirectDpopConnection;
    };

export interface DirectDpopConnection {
  /** The credential store key. */
  readonly connectionId: string;
  readonly httpBaseUrl: string;
}

export interface PreparedConnection {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly target: ConnectionTarget;
  /** What the server said about itself while this connection was prepared. */
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /** A socket that is not a WebSocket to `socketUrl`, such as an RTC data channel. */
  readonly socketTransport?: PreparedSocketTransport;
  /**
   * "unavailable" while the route carries only the RPC socket (an RTC route before its "http"
   * channel and the page's Service Worker are ready, or a server without HTTP over RTC): HTTP
   * requests fail at once with `RemoteEnvironmentHttpUnavailableError`.
   */
  readonly http?: "unavailable";
  /** On RTC routes: runs HTTP on the peer's "http" channel. First-party requests go through it. */
  readonly rtcHttp?: RtcHttpLink;
  /** On RTC routes: the key id of the pairing it dials with. Another tab may pair again since. */
  readonly rtcClientKid?: string;
}

export interface PreparedSocketTransport {
  /** Builds the socket for the session; the URL's query is what the server would have read. */
  readonly webSocketConstructor: Socket.WebSocketConstructor["Service"];
  readonly openTimeout: Duration.Input;
}

export function preparedHttpAvailable(prepared: Pick<PreparedConnection, "http">): boolean {
  return prepared.http !== "unavailable";
}

/**
 * The hostname the environment answers on, or null on an RTC route: its base URL is this app's own
 * origin (the Service Worker prefix), which says nothing about where the environment runs.
 */
export function preparedHostname(
  prepared: Pick<PreparedConnection, "httpBaseUrl" | "target">,
): string | null {
  if (prepared.target._tag === "RtcConnectionTarget") return null;
  try {
    return new URL(prepared.httpBaseUrl).hostname;
  } catch {
    return null;
  }
}

/**
 * A route without HTTP, or an RTC route: agent HTML on the web (sandboxed frames, whose loads skip
 * the Service Worker) stays unavailable on it. Everything else needs only `preparedHttpAvailable`.
 */
function preparedRtcLimited(prepared: Pick<PreparedConnection, "http" | "rtcHttp">): boolean {
  return !preparedHttpAvailable(prepared) || prepared.rtcHttp !== undefined;
}

/** `preparedRtcLimited` once connected; a missing connection is still connecting. */
export function connectionRtcLimited(
  connection: Option.Option<Pick<PreparedConnection, "http" | "rtcHttp">>,
): boolean {
  return Option.isSome(connection) && preparedRtcLimited(connection.value);
}

/** True only once a route is known to carry no HTTP; a missing connection is still connecting. */
export function connectionHttpUnavailable(
  connection: Option.Option<Pick<PreparedConnection, "http">>,
): boolean {
  return Option.isSome(connection) && !preparedHttpAvailable(connection.value);
}

export type SupervisorConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "backoff"
  | "connected"
  | "blocked";

export type ConnectionAttemptStage = "preparing" | "opening" | "synchronizing";

export interface SupervisorConnectionState {
  readonly desired: boolean;
  readonly network: NetworkStatus;
  readonly phase: SupervisorConnectionPhase;
  readonly stage: ConnectionAttemptStage | null;
  readonly attempt: number;
  readonly generation: number;
  readonly lastFailure: ConnectionAttemptError | null;
  readonly retryAt: number | null;
  /** While connected: saved routes whose host refused this device's credential on the way. */
  readonly refusedRouteIds: ReadonlyArray<string>;
  /**
   * Counts returns of the app from the background after which the live socket answered its
   * probe, so it had delivered every earlier update. Missing until the first.
   */
  readonly confirmedResumes?: number;
}

export const NO_REFUSED_ROUTES: ReadonlyArray<string> = Object.freeze([]);

export type ConnectionProjectionPhase = "disconnected" | "synchronizing" | "ready";

export function connectionProjectionPhase(
  state: SupervisorConnectionState,
): ConnectionProjectionPhase {
  switch (state.phase) {
    case "connecting":
      return "synchronizing";
    case "connected":
      return "ready";
    case "available":
    case "offline":
    case "backoff":
    case "blocked":
      return "disconnected";
  }
}

export const AVAILABLE_CONNECTION_STATE: SupervisorConnectionState = Object.freeze({
  desired: false,
  network: "unknown",
  phase: "available",
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  retryAt: null,
  refusedRouteIds: NO_REFUSED_ROUTES,
});
