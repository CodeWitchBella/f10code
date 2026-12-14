import {
  type AuthClientSession,
  isAllowedRtcServiceUrl,
  type RtcSignalingCheck,
} from "@t3tools/contracts";

/** A fresh `RtcTopicPrefix`: 12 base64url characters, 72 random bits. */
export function generateRtcTopicPrefix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

/** The ntfy ACL binds paired devices' mailboxes to the prefix, so it stays while any is paired. */
export function countRtcDevices(sessions: ReadonlyArray<Pick<AuthClientSession, "transport">>) {
  return sessions.filter((session) => session.transport === "rtc").length;
}

/** The first HTTPS origin this environment is reachable at, to open pairing links. */
export function suggestRtcWebAppUrl(candidates: ReadonlyArray<string | null | undefined>) {
  for (const candidate of candidates) {
    if (!candidate || !URL.canParse(candidate)) continue;
    const origin = new URL(candidate).origin;
    if (origin.startsWith("https:") && isAllowedRtcServiceUrl(origin)) return origin;
  }
  return null;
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

/** ntfy answered 429 to one of the test's requests; its per-IP budget refills within a minute. */
export function rtcTestHitRateLimit(checks: ReadonlyArray<RtcSignalingCheck>): boolean {
  return checks.some((check) => check.httpStatus === 429);
}
