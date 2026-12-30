import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { AuthAccessSnapshot, AuthAccessStreamEvent, AuthGrantScopes } from "./auth.ts";
import {
  AuthSessionId,
  ForwardCompatibleArray,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import {
  AuthClientSessionRevokeResult,
  AuthOtherClientSessionsRevokeResult,
  AuthPairingLinkRevokeResult,
} from "./environmentHttp.ts";
import {
  isAllowedRtcServiceUrl,
  isRtcHostPort,
  isRtcStunUrl,
  RtcCreateGuestLinkResult,
  RtcCreatePairingLinkResult,
  RtcDeviceLabel,
  RtcGuestShareId,
  RtcSignalingStatus,
  RtcTestSignalingResult,
  RtcTopicPrefix,
} from "./rtc.ts";

// `f10-auth`: the data channel on which a paired device manages access with the environment's
// gateway. Node never sees it. One JSON text message per data-channel message, either way.

export const RTC_AUTH_CHANNEL_LABEL = "f10-auth";
/** The gateway closes the channel on a larger message; clients refuse to send one. */
export const RTC_AUTH_MAX_MESSAGE_BYTES = 16 * 1024;

/**
 * One of `literals`; any other string decodes to `fallback`, so a newer gateway's value doesn't
 * make the whole message unreadable.
 */
const literalOr = <const Literals extends ReadonlyArray<string>>(
  literals: Literals,
  fallback: Literals[number],
) => {
  const known = Schema.Literals(literals);
  const isKnown = Schema.is(known);
  return Schema.String.pipe(
    Schema.decodeTo(
      known,
      SchemaTransformation.transform<Literals[number], string>({
        decode: (value) => (isKnown(value) ? value : fallback),
        encode: (value) => value,
      }),
    ),
  );
};

const RTC_AUTH_ERROR_CODES = [
  /** The caller's session lacks the scope the op needs, or was revoked while it ran. */
  "forbidden",
  /** A pairing link asked for a scope the caller does not hold. */
  "scope_not_held",
  "invalid",
  "unknown_op",
  /** Too many open pairing or guest links, or too many requests. */
  "busy",
  /** The topic prefix can't change while a non-desktop device is paired or a guest has access. */
  "prefix_locked",
  "unavailable",
  "duplicate_id",
  /** A managed policy forbids it (for example the webhook listener under `webhookTasks: false`). */
  "policy",
  /**
   * The gateway could not write its state. A new pairing or guest link was not created; any other change is
   * in effect, but a restart may undo it until the gateway manages to save it.
   */
  "state_unsaved",
] as const;
export const RtcAuthErrorCode = Schema.Literals(RTC_AUTH_ERROR_CODES);
export type RtcAuthErrorCode = typeof RtcAuthErrorCode.Type;

export const RtcAuthErrorBody = Schema.Struct({
  /** A code this client doesn't know reads as `unavailable`. */
  code: literalOr(RTC_AUTH_ERROR_CODES, "unavailable"),
  detail: Schema.optionalKey(Schema.String),
});
export type RtcAuthErrorBody = typeof RtcAuthErrorBody.Type;

/** The gateway answered a request with an error. */
export class RtcAuthRequestError extends Schema.TaggedError<RtcAuthRequestError>()(
  "RtcAuthRequestError",
  { op: Schema.String, ...RtcAuthErrorBody.fields },
) {
  override get message() {
    return `f10-auth ${this.op} failed: ${this.code}`;
  }
}

/** Pairing links last at most this long (7 days). */
const RTC_AUTH_PAIRING_MAX_TTL_MINUTES = 7 * 24 * 60;

export const RtcAuthPairingCreateArgs = Schema.Struct({
  label: Schema.optionalKey(RtcDeviceLabel),
  /** Defaults to the caller's scopes; must be a non-empty subset of them. */
  scopes: Schema.optionalKey(AuthGrantScopes.check(Schema.isMinLength(1))),
  ttlMinutes: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(RTC_AUTH_PAIRING_MAX_TTL_MINUTES)),
  ),
});
export type RtcAuthPairingCreateArgs = typeof RtcAuthPairingCreateArgs.Type;

const allowedServiceUrl = (expected: string) =>
  TrimmedString.check(
    Schema.makeFilter((url: string) => url === "" || isAllowedRtcServiceUrl(url), { expected }),
  );

/** The gateway's remote access settings. The ntfy token is never sent back, only whether it is set. */
export const RtcGatewaySettings = Schema.Struct({
  remoteEnabled: Schema.Boolean,
  /** `DEFAULT_RTC_NTFY_URL` unless changed; empty: not set. */
  ntfyUrl: Schema.String,
  /** No token: the environment reads and writes as anyone, as on the default server. */
  ntfyTokenSet: Schema.Boolean,
  /** The `<prefix>` of the ntfy ACL `f10-in-<prefix>-*`; empty: not set. */
  topicPrefix: Schema.String,
  /** A paired non-desktop device reads a mailbox under the prefix, so it can't change. */
  topicPrefixLocked: Schema.Boolean,
  /** The user's static host of the web app, which opens pairing links; empty: none. */
  webAppUrl: Schema.String,
  /** `stun:host[:port]`; empty: no STUN. */
  stunUrl: Schema.String,
  /** `host:port` of the webhook listener; empty: off. */
  hooksListen: Schema.String,
  /**
   * What webhook senders call: a proxy or tunnel in front of `hooksListen`; empty: none. Absent
   * from gateways without webhook delivery.
   */
  hooksPublicUrl: Schema.optionalKey(Schema.String),
});
export type RtcGatewaySettings = typeof RtcGatewaySettings.Type;

/**
 * Keys left out keep their value; an empty string clears a field (`ntfyToken` included). A new
 * `ntfyUrl` origin clears the stored token unless the same patch sets one. Release gateways also
 * refuse an `ntfyUrl` over plain http or to the host's loopback or link-local addresses.
 */
export const RtcGatewaySettingsPatch = Schema.Struct({
  remoteEnabled: Schema.optionalKey(Schema.Boolean),
  ntfyUrl: Schema.optionalKey(allowedServiceUrl("an https ntfy URL")),
  ntfyToken: Schema.optionalKey(TrimmedString),
  topicPrefix: Schema.optionalKey(Schema.Union([Schema.Literal(""), RtcTopicPrefix])),
  webAppUrl: Schema.optionalKey(allowedServiceUrl("an https web app URL")),
  stunUrl: Schema.optionalKey(
    TrimmedString.check(
      Schema.makeFilter((url: string) => url === "" || isRtcStunUrl(url), {
        expected: "a stun:host[:port] URL",
      }),
    ),
  ),
  /**
   * `host:port`, or empty to turn the listener off. The gateway also refuses wildcard hosts and
   * privileged ports (`invalid`).
   */
  hooksListen: Schema.optionalKey(
    TrimmedString.check(
      Schema.makeFilter((value: string) => value === "" || isRtcHostPort(value), {
        expected: "host:port",
      }),
    ),
  ),
  hooksPublicUrl: Schema.optionalKey(allowedServiceUrl("an https address")),
});
export type RtcGatewaySettingsPatch = typeof RtcGatewaySettingsPatch.Type;

/**
 * How the gateway fences the server it runs: `full` (servers: user, network and mount
 * namespaces plus Landlock), `flatpak` (Landlock only, the desktop's full fence), `none` (dev).
 * `unknown`: a level this client doesn't know, from a newer gateway; the gateway never sends it.
 */
export const RtcGatewayFenceLevel = literalOr(["full", "flatpak", "none", "unknown"], "unknown");
export type RtcGatewayFenceLevel = typeof RtcGatewayFenceLevel.Type;

export const RtcGatewayWarning = Schema.Literals([
  /** The state file was unreadable and was moved aside: new keys, every device pairs again. */
  "state_reset",
  /** Recent changes could not be written to disk: a restart may undo them. The gateway retries. */
  "state_unsaved",
  /** The server's gateway release was refused, or did not work and was taken back. */
  "update_failed",
  /** The gateway is from an older release than its server, and won't get the server's by itself. */
  "gateway_behind",
  /** Records in the state file no longer checked out and were dropped (the gateway log names them). */
  "state_dropped",
  /** Node reports another environment id than the gateway's state. */
  "environment_mismatch",
  /** Node keeps exiting soon after it starts. Clients can't reach f10-auth until it runs again. */
  "node_crash_loop",
  /** Node speaks no link protocol this gateway does; it runs but refuses every session. */
  "node_incompatible",
  /** The managed policy file is unreadable, so remote clients are refused. */
  "policy_invalid",
  /** A folder systemd reads units from is a symlink, which the server could swap. */
  "fence_linked_dir",
  /** The last ntfy request failed, by `RtcSignalingFailureCategory`. */
  "ntfy_unreachable",
  "ntfy_unauthorized",
  "ntfy_forbidden",
  "ntfy_rate_limited",
  "ntfy_protocol",
]);
export type RtcGatewayWarning = typeof RtcGatewayWarning.Type;

/** Whether the gateway takes webhooks: `blocked` is a managed policy without webhook tasks. */
const RtcGatewayWebhooks = Schema.Struct({
  state: literalOr(["off", "listening", "failed", "blocked", "unknown"], "unknown"),
  /** Why `failed`; the gateway tries again every minute. */
  error: Schema.optionalKey(literalOr(["in_use", "no_address", "failed"], "failed")),
});

export const RtcGatewayStatus = Schema.Struct({
  ...RtcSignalingStatus.fields,
  fence: RtcGatewayFenceLevel,
  /** Warnings this client doesn't know are dropped. */
  warnings: ForwardCompatibleArray(RtcGatewayWarning),
  gatewayVersion: TrimmedNonEmptyString,
  /** Absent from gateways without webhook delivery. */
  webhooks: Schema.optionalKey(RtcGatewayWebhooks),
});
export type RtcGatewayStatus = typeof RtcGatewayStatus.Type;

const NoArgs = Schema.Struct({});
const GuestArgs = Schema.Struct({ shareId: RtcGuestShareId });
/** False: there was nothing to end. */
const GuestRevokeResult = Schema.Struct({ revoked: Schema.Boolean });

/**
 * Every op: its args, its result and, for subscriptions, the event kind that follows it. A
 * channel holds at most one subscription per kind: subscribing again answers a fresh snapshot,
 * never a second copy of each event. No unsubscribe; it ends with the channel.
 */
export const RTC_AUTH_OPS = {
  /** `access:read`. */
  "access.subscribe": { args: NoArgs, result: AuthAccessSnapshot, event: "access" },
  /** `access:write`. */
  "pairing.create": { args: RtcAuthPairingCreateArgs, result: RtcCreatePairingLinkResult },
  /** `access:write`. */
  "pairing.revoke": {
    args: Schema.Struct({ pairingLinkId: TrimmedNonEmptyString }),
    result: AuthPairingLinkRevokeResult,
  },
  /**
   * `access:write` and `orchestration:read`. A link for a new guest, good for 24 hours. It opens
   * nothing until the server ties `shareId` to a thread. `unavailable` also when that server is too
   * old for guests.
   */
  "guest.create": { args: NoArgs, result: RtcCreateGuestLinkResult },
  /** `access:write`. No other browser gets in; those already in stay until the guest ends. */
  "guest.revokeLink": { args: GuestArgs, result: GuestRevokeResult },
  /** `access:write`. The guest's link and all its browsers. */
  "guest.revoke": { args: GuestArgs, result: GuestRevokeResult },
  /** `access:write`, or the caller's own session ("forget this device"). */
  "device.revoke": {
    args: Schema.Struct({ sessionId: AuthSessionId }),
    result: AuthClientSessionRevokeResult,
  },
  /** `access:write`. Ends every guest and guest link too; their browsers count in the result. */
  "device.revokeOthers": { args: NoArgs, result: AuthOtherClientSessionsRevokeResult },
  /** `access:write`, or the caller's own session. */
  "device.rename": {
    args: Schema.Struct({ sessionId: AuthSessionId, label: RtcDeviceLabel }),
    result: NoArgs,
  },
  /** `access:read`. */
  "settings.get": { args: NoArgs, result: RtcGatewaySettings },
  /** Every grant scope (`AuthGrantScope`), else `forbidden`. Answers the settings as saved. */
  "settings.update": { args: RtcGatewaySettingsPatch, result: RtcGatewaySettings },
  /** `access:write`. Tests the stored settings. */
  "settings.test": { args: NoArgs, result: RtcTestSignalingResult },
  /** `access:read`. */
  "status.subscribe": { args: NoArgs, result: RtcGatewayStatus, event: "status" },
} as const;

type RtcAuthOps = typeof RTC_AUTH_OPS;
export type RtcAuthOp = keyof RtcAuthOps;
export type RtcAuthSubscribeOp = {
  [Op in RtcAuthOp]: RtcAuthOps[Op] extends { readonly event: string } ? Op : never;
}[RtcAuthOp];
export type RtcAuthRequestOp = Exclude<RtcAuthOp, RtcAuthSubscribeOp>;
export type RtcAuthArgs<Op extends RtcAuthOp> = RtcAuthOps[Op]["args"]["Type"];
export type RtcAuthResult<Op extends RtcAuthOp> = RtcAuthOps[Op]["result"]["Type"];

export const RtcAuthOpName = Schema.Literals(
  Object.keys(RTC_AUTH_OPS) as [RtcAuthOp, ...Array<RtcAuthOp>],
);

/** Client → gateway. `id` strictly increases per channel. `args` is the op's args, encoded. */
export const RtcAuthRequest = Schema.Struct({
  v: Schema.Literal(1),
  id: PositiveInt,
  op: RtcAuthOpName,
  args: Schema.optionalKey(Schema.Unknown),
});
export type RtcAuthRequest = typeof RtcAuthRequest.Type;

/** Gateway → client, one per request. `result` is the op's result, encoded. */
export const RtcAuthResponse = Schema.Union([
  Schema.Struct({
    v: Schema.Literal(1),
    id: PositiveInt,
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    v: Schema.Literal(1),
    id: PositiveInt,
    ok: Schema.Literal(false),
    error: RtcAuthErrorBody,
  }),
]);
export type RtcAuthResponse = typeof RtcAuthResponse.Type;

/**
 * Gateway → client after a subscription's result: `access` carries an `AuthAccessStreamEvent`,
 * `status` a `RtcGatewayStatus`. Clients ignore kinds they don't know.
 */
export const RtcAuthEvent = Schema.Struct({
  v: Schema.Literal(1),
  ev: Schema.String,
  seq: Schema.Int,
  payload: Schema.Unknown,
});
export type RtcAuthEvent = typeof RtcAuthEvent.Type;

export const RTC_AUTH_EVENTS = {
  access: AuthAccessStreamEvent,
  status: RtcGatewayStatus,
} as const;
export type RtcAuthEventKind = keyof typeof RTC_AUTH_EVENTS;
export type RtcAuthEventPayload<Op extends RtcAuthSubscribeOp> =
  (typeof RTC_AUTH_EVENTS)[RtcAuthOps[Op]["event"]]["Type"];

/** Any message the gateway sends on the channel. */
export const RtcAuthServerMessage = Schema.Union([RtcAuthResponse, RtcAuthEvent]);
export type RtcAuthServerMessage = typeof RtcAuthServerMessage.Type;
