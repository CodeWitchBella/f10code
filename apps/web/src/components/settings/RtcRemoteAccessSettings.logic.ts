import {
  type AuthClientSession,
  AuthGrantScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  DEFAULT_RTC_NTFY_URL,
  isAllowedRtcServiceUrl,
  type RtcSignalingCheck,
} from "@t3tools/contracts/rtc";
import {
  type RtcAuthErrorCode,
  RtcAuthRequestError,
  type RtcGatewayFenceLevel,
  type RtcGatewayWarning,
} from "@t3tools/contracts/rtcAuth";
import { gatewayUpdateWarning } from "@t3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RtcAuthUnavailable } from "@t3tools/client-runtime/rtc";
import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import { hostedWebAppUrl } from "@t3tools/shared/distribution";
import * as Schema from "effect/Schema";
import { msg, type Msg, mSource } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

/** A fresh `RtcTopicPrefix`: 12 base64url characters, 72 random bits. */
export function generateRtcTopicPrefix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

/** The first HTTPS origin this environment is reachable at, to open pairing links. */
export function suggestRtcWebAppUrl(candidates: ReadonlyArray<string | null | undefined>) {
  for (const candidate of candidates) {
    if (!candidate || !URL.canParse(candidate)) continue;
    const { origin, hostname } = new URL(candidate);
    // `.invalid` never resolves: the desktop's gateway primary uses `rtc.invalid` as a placeholder.
    if (hostname.endsWith(".invalid")) continue;
    if (origin.startsWith("https:") && isAllowedRtcServiceUrl(origin)) return origin;
  }
  return null;
}

/**
 * What an empty web app URL starts as: the F10 team's web app for the environment's track, or with
 * another ntfy server, which that app can't use, the environment's own address.
 */
export function defaultRtcWebAppUrl(
  ntfyUrl: string,
  releaseTrack: ReleaseTrack | null,
  ownAddress: string | null,
) {
  if (ntfyUrl !== DEFAULT_RTC_NTFY_URL) return ownAddress;
  return releaseTrack === null ? null : hostedWebAppUrl(releaseTrack);
}

/** ntfy derives a tier's request limits from its message limit: a burst of 1,000, one per ~2 s. */
const NTFY_ENVIRONMENT_TIER = "f10-environment";

/**
 * The ntfy CLI commands that give this environment's token exactly the access it needs. The tier
 * makes ntfy count the environment's requests against its user instead of its IP address, with
 * higher limits, so devices on the same network can't use up the budget it answers from.
 */
export function ntfySetupCommands(topicPrefix: string): string {
  const user = `f10-${topicPrefix}`;
  return [
    "ntfy access everyone 'f10-in-*' write-only",
    "ntfy access everyone 'f10-reply-*' read-only",
    `ntfy tier add --ignore-exists --name="F10 environment" --message-limit=20000 --reservation-limit=0 ${NTFY_ENVIRONMENT_TIER}`,
    `ntfy user add --role=user ${user}`,
    `ntfy user change-tier ${user} ${NTFY_ENVIRONMENT_TIER}`,
    `ntfy access ${user} 'f10-in-${topicPrefix}-*' read-only`,
    `ntfy access ${user} 'f10-reply-*' write-only`,
    `ntfy token add ${user}`,
  ].join("\n");
}

/** ntfy answered 429 to one of the test's requests, so the checks after it say nothing. */
export function rtcTestHitRateLimit(checks: ReadonlyArray<RtcSignalingCheck>): boolean {
  return checks.some((check) => check.httpStatus === 429);
}

/** The gateway lets only a device that could grant every scope change its settings. */
export function holdsEveryGrantScope(scopes: ReadonlyArray<AuthEnvironmentScope>): boolean {
  return AuthGrantScope.literals.every((scope) => scopes.includes(scope));
}

const GATEWAY_WARNING_LABELS: Record<
  Exclude<RtcGatewayWarning, "node_incompatible" | "update_failed" | "gateway_behind">,
  Msg | string
> = {
  state_reset: msg(
    "The gateway's saved state could not be read and was reset. Every device has to pair again.",
  ),
  state_unsaved: msg(
    "Recent changes to devices or settings could not be saved, so a restart may undo them. The host's disk may be full: free up space there. The gateway keeps trying.",
  ),
  state_dropped: msg(
    "Some saved devices or pairing links no longer checked out and were removed. The gateway log names them.",
  ),
  environment_mismatch: msg(
    "The server reports a different environment than the gateway holds. Check the F10 Code install on the host.",
  ),
  node_crash_loop: msg(
    "The server keeps crashing. While it is down, devices can't connect: manage them on the host with f10-gateway devices and f10-gateway revoke.",
  ),
  policy_invalid: msg("The managed policy file could not be read, so remote devices are refused."),
  fence_linked_dir: msg(
    "A folder that systemd reads units from on the host, such as ~/.config, is a symbolic link. The server could swap it to run programs outside its sandbox. Replace it with a real folder.",
  ),
  ntfy_unreachable: msg("New connections fail: the ntfy server cannot be reached."),
  ntfy_unauthorized: msg("New connections fail: ntfy rejected the token or requires one."),
  ntfy_forbidden: msg(
    "New connections fail: ntfy doesn't allow this environment to read its mailboxes or to write to f10-reply-*. Check the token's permissions on the ntfy server. Test shows which one is missing.",
  ),
  ntfy_rate_limited: msg("New connections are paused until ntfy lifts its rate limit."),
  ntfy_protocol: msg("New connections fail: ntfy answered unexpectedly."),
};

export function gatewayWarningLabel(warning: RtcGatewayWarning): Msg | string {
  if (warning === "update_failed" || warning === "gateway_behind") {
    return gatewayUpdateWarning(warning);
  }
  if (warning !== "node_incompatible") return GATEWAY_WARNING_LABELS[warning];
  return msg`The server and the gateway are from different versions, so no device can connect. If you installed with install.sh, run f10 status on the host: it says what you can do. If you installed the f10code-server package, only restart the server. In the Flatpak, restart F10 Code.`;
}

export const GATEWAY_FENCE_LABELS: Record<RtcGatewayFenceLevel, Msg | string> = {
  full: msg("Full: the server runs in its own namespaces under Landlock."),
  flatpak: msg("Flatpak sandbox, with Landlock rules around the gateway."),
  none: msg("None: the server runs without a fence (development build)."),
  unknown: msg("A level this app doesn't know yet. Update the app."),
};

/** What the gateway's `invalid` detail names, from its first word. */
function invalidMessage(detail: string | undefined): Msg | string {
  const field = detail?.split(/[:\s]/u)[0];
  switch (field) {
    case "ntfyUrl":
      return msg(
        "The ntfy server must use HTTPS and can't be this machine's loopback, link-local or unspecified address.",
      );
    case "webAppUrl":
    case "hooksPublicUrl":
      return msg("Enter an https:// URL.");
    case "hooksListen":
      return msg(
        "Enter an IP address or localhost with a port of 1024 or higher, such as 127.0.0.1:8787. Addresses that listen everywhere are refused.",
      );
    case "label":
      return msg("Use 1 to 80 characters, without control characters.");
    case "ntfyToken":
      return msg("That doesn't look like an ntfy access token.");
    case "stunUrl":
      return msg("Enter stun:host or stun:host:port.");
    case "topicPrefix":
      return msg("Use 1 to 32 letters, digits, - or _.");
    case "ttlMinutes":
      return msg("A pairing link can last at most 7 days.");
    default:
      return msg("The gateway refused this value.");
  }
}

/** A refusal from the environment's gateway (`RtcAuthRequestError`), in words. */
export function gatewayErrorMessage(
  error: {
    readonly code: RtcAuthErrorCode;
    readonly op?: string;
    readonly detail?: string | undefined;
  },
  resolve: MessageResolver = mSource,
): string {
  switch (error.code) {
    case "forbidden":
      return error.detail?.includes("every scope")
        ? resolve(msg("Only a device that holds every permission can change these settings."))
        : resolve(msg("This device isn't allowed to do that."));
    case "scope_not_held":
      return resolve(msg("A pairing link can't grant permissions this device doesn't hold."));
    case "invalid":
      return resolve(invalidMessage(error.detail));
    case "busy":
      return resolve(
        msg(
          "The gateway is busy: at most 16 pairing links can be open, and one test runs at a time.",
        ),
      );
    case "prefix_locked":
      return resolve(
        msg(
          "The topic prefix can't change while a remote device is paired, a pairing link is open or a guest has access. Revoke them first.",
        ),
      );
    case "policy":
      return resolve(msg("Your organization's policy doesn't allow this."));
    case "unavailable":
      if (error.detail === "rate_limited") {
        return resolve(msg("ntfy rate limit hit, try again later"));
      }
      if (error.detail?.startsWith("remote access is not set up")) {
        return resolve(msg("Set the ntfy server, topic prefix and web app URL first."));
      }
      if (error.detail === "web app URL") {
        return resolve(msg("Set a valid web app URL first."));
      }
      return resolve(msg("The gateway can't do this right now."));
    case "state_unsaved":
      return resolve(
        error.op === "pairing.create"
          ? msg(
              "The host could not save the pairing link, so it was not created. Its disk may be full: free up space there, then try again.",
            )
          : msg(
              "This is in effect now, but the host could not save it, so a restart there may undo it. Its disk may be full: free up space there. The gateway keeps trying, and Settings → Sharing & access warns until it is saved.",
            ),
      );
    case "unknown_op":
    case "duplicate_id":
      return resolve(msg("The gateway doesn't support this. Update F10 Code on the host."));
  }
}

/**
 * Revoking every other device from a remote one also revokes the desktop window on the host,
 * which can then pair itself again only once no remote device is left (S3 review F8).
 */
export function revokeOthersLocksOutDesktop(
  sessions: ReadonlyArray<Pick<AuthClientSession, "current" | "client">>,
): boolean {
  const isDesktop = ({ client: { deviceType } }: Pick<AuthClientSession, "client">) =>
    deviceType === "desktop";
  const currentSession = sessions.find(({ current }) => current);
  return (
    currentSession !== undefined &&
    !isDesktop(currentSession) &&
    sessions.some((clientSession) => !clientSession.current && isDesktop(clientSession))
  );
}

const isGatewayRefusal = Schema.is(RtcAuthRequestError);

/** The change is in effect, but a restart of the host may undo it. */
export const isUnsavedByGateway = (error: unknown) =>
  isGatewayRefusal(error) && error.code === "state_unsaved";

const isGatewayUnavailable = Schema.is(RtcAuthUnavailable);

/**
 * A failed gateway request in words: the gateway's refusal, else the error's own message.
 * `fallback` also stands in for a gateway that didn't answer, whose error is only for logs.
 */
export function gatewayCommandErrorMessage(
  error: unknown,
  fallback: string,
  resolve: MessageResolver,
) {
  if (isGatewayRefusal(error)) return gatewayErrorMessage(error, resolve);
  if (isGatewayUnavailable(error)) return fallback;
  return error instanceof Error ? (thrownErrorMessage(error, resolve) ?? fallback) : fallback;
}
