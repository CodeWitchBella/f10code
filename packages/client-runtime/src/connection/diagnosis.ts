import * as DateTime from "effect/DateTime";

import type {
  ConnectionAttemptError,
  ConnectionFailureCause,
  ConnectionHop,
  SupervisorConnectionState,
} from "./model.ts";
import { presentConnectionState } from "./presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  /** Names the part that failed, e.g. "T3 Code on Mac mini did not answer". */
  readonly headline: string;
  readonly retryAttempt: number | null;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
  /** Only mobile reports this, from its network type; it changes what a failed direct path means. */
  readonly networkType?: "cellular" | undefined;
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause: ConnectionFailureCause | "offline" | "outdated" | null;
  /** The failure named no hop, so the hops before this one were never probed. */
  readonly guessed?: true;
}

function locate(input: ConnectionDiagnosisInput): Located | null {
  const failure = input.state.lastFailure;
  if (input.state.network === "offline" || input.state.phase === "offline") {
    return { hop: "device", cause: "offline" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired) {
    return { hop: "server", cause: "outdated" };
  }
  if (failure?.hop !== undefined) {
    return { hop: failure.hop, cause: failure.failureCause ?? null };
  }
  if (failure !== null) {
    return { hop: "server", cause: null, guessed: true };
  }
  return null;
}

/** Unanswered RTC dials before the headline also suggests this device was removed. */
const RTC_UNANSWERED_DIALS_BEFORE_REMOVAL_HINT = 3;

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  attempt: number,
  resolve: M,
): string {
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "outdated":
      return resolve(msg`${{ host }} runs an older T3 Code`);
    case "clock_skew":
      return resolve(msg("This device's clock is off"));
    case "session_expired":
      return resolve(msg`This device's session on ${{ host }} expired`);
    case "session_revoked":
      return resolve(msg`This device's access to ${{ host }} was revoked`);
    case "missing_credential":
      return resolve(msg`T3 Code on ${{ host }} did not receive this device's sign-in`);
    case "dpop_proof_rejected":
      return resolve(msg`T3 Code on ${{ host }} rejected this device's sign-in proof`);
    case "server_error":
      return resolve(msg`T3 Code on ${{ host }} returned an error`);
    case "rtc_keys_missing":
      return resolve(msg`This device lost its keys for ${{ host }}`);
    case "rtc_signaling_unavailable":
      return failure?.httpStatus === undefined
        ? resolve(
            msg`The signaling server for ${{ host }} could not be reached, or is rate-limiting this device`,
          )
        : resolve(msg`The signaling server for ${{ host }} did not answer`);
    case "rtc_signaling_rate_limited":
      return resolve(msg`ntfy rate limit hit while reaching ${{ host }}`);
    case "rtc_no_answer":
      // A revoked device past its refusal window gets no answer at all.
      return attempt >= RTC_UNANSWERED_DIALS_BEFORE_REMOVAL_HINT
        ? resolve(
            msg`${{ host }} didn't answer. It may be offline, or this device may have been removed.`,
          )
        : resolve(msg`T3 Code on ${{ host }} did not answer`);
    case "rtc_unverified_answers":
      return resolve(msg("Answers from the signaling server failed verification"));
    case "rtc_refused":
      return resolve(msg`T3 Code on ${{ host }} refused the connection`);
    case "rtc_revoked":
      return resolve(msg`This device was removed from ${{ host }}. Pair again.`);
    case "rtc_peer_failed":
    case "rtc_peer_failed_without_stun":
      return resolve(msg`This device could not open the encrypted connection to ${{ host }}`);
    case "rtc_certificate_mismatch":
      return resolve(msg`The connection to ${{ host }} failed its security check`);
    case "rtc_dtls_unsupported":
      return resolve(msg("This browser doesn't support the encryption F10 needs (DTLS 1.3)"));
    case "ssh_pair_again":
    case "direct_pair_again":
      return resolve(msg("Pair this environment again"));
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "signaling":
      return resolve(msg`The signaling server for ${{ host }} did not answer`);
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg`This device does not have permission to access ${{ host }}`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg`T3 Code on ${{ host }} did not accept this device`)
        : resolve(msg`T3 Code on ${{ host }} did not answer`);
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  networkType: ConnectionDiagnosisInput["networkType"],
  resolve: M,
): string[] {
  switch (located.cause) {
    case "offline":
      return [resolve(msg("Connect this device to the internet. T3 Code reconnects on its own."))];
    case "outdated":
      return [resolve(msg`Update T3 Code on ${{ host }}.`)];
    case "clock_skew":
      return [
        resolve(
          msg`Turn on automatic date and time on this device and on ${{ host }}, then retry.`,
        ),
      ];
    case "session_expired":
      return [
        resolve(
          msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "session_revoked":
      return [
        resolve(
          msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "missing_credential":
      return [
        resolve(
          msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "dpop_proof_rejected":
      return [
        resolve(
          msg`Retry. If it keeps failing, check any proxy between this device and ${{ host }}, or pair this device again.`,
        ),
      ];
    case "rtc_keys_missing":
      return [resolve(msg`Pair this device again with a new pairing link from ${{ host }}.`)];
    case "rtc_signaling_unavailable":
      return [
        resolve(msg`Check that this device can reach the ntfy server ${{ host }} signals through.`),
        resolve(
          msg(
            "ntfy limits requests per network address. If other devices here connect too, try again later.",
          ),
        ),
        resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
      ];
    case "rtc_signaling_rate_limited":
      return [resolve(msg("Try again later. Other devices on this network share ntfy's limit."))];
    case "rtc_no_answer":
      return [
        resolve(
          msg`Make sure T3 Code is running on ${{ host }} with end-to-end encrypted access turned on.`,
        ),
        resolve(
          msg`If this device was removed from ${{ host }}, pair it again with a new pairing link.`,
        ),
      ];
    case "rtc_unverified_answers":
      return [
        resolve(
          msg`Something other than ${{ host }} answered, and this device ignored it. Retry; if it keeps happening, the signaling server may be altering messages.`,
        ),
      ];
    case "rtc_refused":
      return [
        resolve(
          msg`Update T3 Code on this device and on ${{ host }} so they run compatible releases.`,
        ),
      ];
    case "rtc_revoked":
      return [
        resolve(
          msg`Pair this device again with a new pairing link from ${{ host }}, or remove ${{ host }} from this device.`,
        ),
      ];
    case "rtc_peer_failed":
    case "rtc_peer_failed_without_stun":
      return [
        resolve(
          msg(
            "Both devices need a network path to each other: the same LAN, Tailscale, or public IPv6.",
          ),
        ),
        ...(located.cause === "rtc_peer_failed_without_stun"
          ? [
              resolve(
                msg`${{ host }} has no STUN server set, so devices behind home routers can't connect directly. Set one in ${{ host }}'s Settings → Sharing & access.`,
              ),
            ]
          : []),
        networkType === "cellular" && located.cause === "rtc_peer_failed"
          ? resolve(
              msg(
                "Mobile networks often block direct connections. Try Wi-Fi or Tailscale, or enable IPv6 on the computer's network.",
              ),
            )
          : resolve(
              msg(
                "Strict NAT, common on mobile data and some corporate networks, can block direct connections. Try a network where both devices can reach each other, such as the same Wi-Fi or a VPN like Tailscale.",
              ),
            ),
        resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
      ];
    case "rtc_certificate_mismatch":
      return [
        resolve(
          msg`Retry. If it keeps failing, something between this device and ${{ host }} may be intercepting the connection.`,
        ),
      ];
    case "rtc_dtls_unsupported":
      return [
        resolve(msg("Update this browser, or open the app in a current Chrome or Firefox.")),
        resolve(msg("Or use the desktop or mobile app.")),
      ];
    case "server_error":
      return [
        resolve(msg`Retry. If it keeps failing, restart T3 Code on ${{ host }}.`),
        resolve(
          msg`If that doesn't help, copy the diagnostics and check T3 Code's log on ${{ host }} for the trace ID.`,
        ),
      ];
    case "ssh_pair_again":
      return [
        resolve(
          msg`F10 no longer connects through an SSH tunnel. Pair ${{ host }} again over SSH: F10 then connects to it directly, end-to-end encrypted.`,
        ),
      ];
    case "direct_pair_again":
      return [
        resolve(
          msg`F10 only connects end-to-end encrypted. On ${{ host }}, create an end-to-end encrypted pairing link in Settings → Sharing & access, then pair again with it here.`,
        ),
        resolve(msg`Or remove ${{ host }} from this device.`),
      ];
    case null:
      break;
  }
  switch (located.hop) {
    case "signaling":
      return [resolve(msg("Retry. If it keeps failing, copy the diagnostics."))];
    case "device":
      return [
        resolve(msg("Restart T3 Code on this device.")),
        resolve(msg`If it keeps failing, remove ${{ host }} from this device and add it again.`),
      ];
    case "server":
      if (failure?.reason === "permission") {
        return [
          resolve(
            msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
          ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            resolve(
              msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
          ]
        : [
            resolve(msg`Make sure T3 Code is running on ${{ host }}.`),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

const HOP_ORDER: ReadonlyArray<ConnectionHop> = ["device", "server"];
/** RTC routes reach the server through a signaling server first. */
const RTC_HOP_ORDER: ReadonlyArray<ConnectionHop> = ["device", "signaling", "server"];

function hopLabel(hop: ConnectionHop, host: string, resolve: M): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "signaling":
      return resolve(msg("Signaling server"));
    case "server":
      return resolve(msg`T3 Code on ${{ host }}`);
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mSource,
): ConnectionDiagnosis | null {
  const located = locate(input);
  if (located === null) return null;
  const host = input.hostLabel;
  const failure = input.state.lastFailure;
  const hopOrder =
    located.hop === "signaling" || located.cause?.startsWith("rtc_") === true
      ? RTC_HOP_ORDER
      : HOP_ORDER;
  const failedIndex = hopOrder.indexOf(located.hop);
  const hops = hopOrder.map((hop, index): ConnectionDiagnosisHop => ({
    hop,
    label: hopLabel(hop, host, resolve),
    result:
      index === failedIndex
        ? "failed"
        : index < failedIndex && located.guessed !== true
          ? "ok"
          : "unchecked",
  }));

  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    located.cause ?? failure?.reason,
  );
  add(resolve(msg("HTTP status")), failure?.httpStatus);
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  return {
    headline: headline(host, located, failure, input.state.attempt, resolve),
    retryAttempt:
      presentConnectionState(input.state).phase === "reconnecting" ? input.state.attempt : null,
    hops,
    steps: steps(host, located, failure, input.networkType, resolve),
    facts,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `T3 Code connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
  ].join("\n");
}
