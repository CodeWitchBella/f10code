import { GUEST_LINK_REFUSAL, pairingCodeProblem } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import { readHostedPairingRequest } from "../../hostedPairing";
import type { MessageResolver } from "../../i18n/messages";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { ServerAuthPolicy } from "@t3tools/contracts/auth";
import type {
  DesktopBridge,
  DesktopServerExposureState,
  DesktopSshEnvironmentTarget,
  DesktopUpdateState,
  DesktopWslState,
} from "@t3tools/contracts/ipc";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import { parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import { DIRECT_PAIRING_REFUSAL, hostedNtfyRefusal } from "../../hostedApp";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";

type WslEnableBridge = Pick<DesktopBridge, "setWslBackendEnabled" | "setWslDistro" | "setWslOnly">;

/** Desktop skips Tailscale probing until network/Serve is enabled to avoid macOS prompts; a missing
 * endpoint then means unchecked, not unavailable. */
export function isTailscaleDetectionSkipped(
  state: Pick<DesktopServerExposureState, "mode" | "tailscaleServeEnabled"> | null,
): boolean {
  return state !== null && state.mode !== "network-accessible" && !state.tailscaleServeEnabled;
}

export function resolveTailscaleServeBaseUrl(
  endpoint: Pick<AdvertisedEndpoint, "httpBaseUrl"> | null,
  port: number,
  isPortValid: boolean,
): string | null {
  if (!endpoint) return null;
  if (!isPortValid) return endpoint.httpBaseUrl;
  try {
    const url = new URL(endpoint.httpBaseUrl);
    url.port = String(port);
    return url.toString().replace(/\/$/u, "");
  } catch {
    return endpoint.httpBaseUrl;
  }
}

export function isWslSettingsRowVisible(input: {
  readonly state: DesktopWslState | null;
  readonly error: string | null;
}): boolean {
  const { state, error } = input;
  return state ? state.available || state.enabled || state.wslOnly : error !== null;
}

/**
 * Once client/server versions match, this passive Version label follows the sidebar update action,
 * including retryable failures. Rechecks retain downloaded-update labels; `state` is null outside desktop.
 */
export function resolveLocalVersionStatusLabel(
  state: DesktopUpdateState | null,
  resolve: MessageResolver = mSource,
): string {
  if (!state) return resolve(msg("Up to date"));
  if (state.status === "downloading") {
    return state.availableVersion
      ? resolve(msg`Downloading update ${{ version: state.availableVersion }}`)
      : resolve(msg("Downloading update"));
  }
  const action = resolveDesktopUpdateButtonAction(state);
  if (
    action === "install" ||
    state.status === "downloaded" ||
    (state.status === "checking" && state.downloadedVersion !== null)
  ) {
    const version = getDesktopUpdateDownloadedVersion(state);
    return version
      ? resolve(msg`Update ${{ version }} downloaded`)
      : resolve(msg("Update downloaded"));
  }
  if (action === "download" || state.status === "manual") {
    return state.availableVersion
      ? resolve(msg`Update ${{ version: state.availableVersion }} available`)
      : resolve(msg("Update available"));
  }
  if (state.status === "error") {
    return state.errorContext === "check"
      ? resolve(msg("Could not check for updates"))
      : resolve(msg("Update failed"));
  }
  return resolve(msg("Up to date"));
}

export async function applyWslEnableSelection(input: {
  readonly bridge: WslEnableBridge;
  readonly mode: "both" | "wsl-only";
  readonly nextDistro: string | null;
  readonly persistedDistro: string | null;
}): Promise<DesktopWslState> {
  const { bridge, mode, nextDistro, persistedDistro } = input;

  // Stage preferences before enabling; only the final call should relaunch WSL with the complete selection.
  await bridge.setWslOnly(mode === "wsl-only");
  if (persistedDistro !== nextDistro) {
    await bridge.setWslDistro(nextDistro);
  }
  return await bridge.setWslBackendEnabled(true);
}

export function formatAccessTimestamp(value: string, timestampFormat: TimestampFormat): string {
  return formatDateTimeTimestamp(value, timestampFormat) || value;
}

function decodeSshUriUsername(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseManualDesktopSshTarget(
  input: {
    readonly host: string;
    readonly username: string;
    readonly port: string;
  },
  resolve: MessageResolver = mSource,
): DesktopSshEnvironmentTarget {
  const rawHost = input.host.trim();
  if (rawHost.length === 0) {
    throw new Error(resolve(msg("SSH host or alias is required.")));
  }

  // `ssh` also accepts its URI form, ssh://[user@]host[:port][/], with a percent-encoded user.
  const sshUri = /^ssh:\/\/(.*?)\/?$/iu.exec(rawHost);
  let hostname = sshUri ? sshUri[1]! : rawHost;
  let username = input.username.trim() || null;
  let port: number | null = null;

  const atIndex = hostname.lastIndexOf("@");
  if (atIndex > 0) {
    const inlineUsername = hostname.slice(0, atIndex).trim();
    hostname = hostname.slice(atIndex + 1).trim();
    if (!username && inlineUsername.length > 0) {
      username = sshUri ? decodeSshUriUsername(inlineUsername) : inlineUsername;
    }
  }

  const bracketedHostMatch = /^\[([^\]]+)\](?::(\d+))?$/u.exec(hostname);
  if (bracketedHostMatch) {
    hostname = bracketedHostMatch[1]!.trim();
    if (bracketedHostMatch[2]) {
      port = Number.parseInt(bracketedHostMatch[2], 10);
    }
  } else {
    const colonSegments = hostname.split(":");
    if (colonSegments.length === 2 && /^\d+$/u.test(colonSegments[1] ?? "")) {
      hostname = colonSegments[0]!.trim();
      port = Number.parseInt(colonSegments[1]!, 10);
    }
  }

  const rawPort = input.port.trim();
  if (rawPort.length > 0) {
    port = /^\d+$/u.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
  }

  if (hostname.length === 0) {
    throw new Error(resolve(msg("SSH host or alias is required.")));
  }

  if (port !== null && (!Number.isInteger(port) || port <= 0 || port > 65_535)) {
    throw new Error(resolve(msg("SSH port must be between 1 and 65535.")));
  }

  return {
    alias: hostname,
    hostname,
    username,
    port,
  };
}

/**
 * Null for an end-to-end encrypted (RTC) link, valid or not: its code must never reach the host
 * it names (the web app's server), so it pairs only through `parseRemotePairingFields`'s RTC case.
 */
export function parsePairingUrlFields(
  input: string,
): { readonly host: string; readonly pairingCode: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (parseRtcPairingLink(trimmed)._tag !== "NotRtc") return null;

  try {
    const urlLikeInput =
      /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(trimmed) || trimmed.startsWith("//")
        ? trimmed
        : `https://${trimmed}`;
    const url = new URL(urlLikeInput, window.location.origin);
    const hostedPairingRequest = readHostedPairingRequest(url);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host,
        pairingCode: hostedPairingRequest.token,
      };
    }

    const pairingCode = getPairingTokenFromUrl(url);
    if (!pairingCode) return null;
    return {
      host: url.origin,
      pairingCode,
    };
  } catch {
    return null;
  }
}

export const INVALID_RTC_PAIRING_LINK = msg(
  "This end-to-end encrypted pairing link is incomplete or damaged. Copy the whole link again.",
);

/** Why an encrypted link that isn't a pairing link can't add an environment. */
export const rtcPairingLinkRefusal = (link: { readonly _tag: "Invalid" | "Guest" }) =>
  link._tag === "Guest" ? GUEST_LINK_REFUSAL : INVALID_RTC_PAIRING_LINK;

export type RemotePairingFields =
  | { readonly kind: "bearer"; readonly host: string; readonly pairingCode: string }
  /** The whole link, fragment included: its keys and mailbox live there, and maybe its code. */
  | { readonly kind: "rtc"; readonly pairingLink: string; readonly pairingCode?: string };

export function parseRemotePairingFields(
  input: {
    readonly host: string;
    readonly pairingCode: string;
  },
  resolve: MessageResolver = mSource,
): RemotePairingFields {
  const rtc = parseRtcPairingLink(input.host.trim());
  if (rtc._tag === "Valid" || rtc._tag === "NeedsCode") {
    const refusal = hostedNtfyRefusal(rtc.fragment.nt);
    if (refusal !== null) throw new Error(resolve(refusal));
    if (rtc._tag === "Valid") return { kind: "rtc", pairingLink: input.host.trim() };
    const problem = pairingCodeProblem(input.pairingCode);
    if (problem !== null) throw new Error(resolve(problem));
    return { kind: "rtc", pairingLink: input.host.trim(), pairingCode: input.pairingCode };
  }
  if (rtc._tag !== "NotRtc") throw new Error(resolve(rtcPairingLinkRefusal(rtc)));
  if (DIRECT_PAIRING_REFUSAL !== null) throw new Error(resolve(DIRECT_PAIRING_REFUSAL));
  const parsedPairingUrl = parsePairingUrlFields(input.host);
  if (parsedPairingUrl) return { kind: "bearer", ...parsedPairingUrl };

  const host = input.host.trim();
  const pairingCode = input.pairingCode.trim();
  if (!host) {
    throw new Error(resolve(msg("Enter a backend host.")));
  }
  if (!pairingCode) {
    throw new Error(resolve(msg("Enter a pairing code.")));
  }
  return { kind: "bearer", host, pairingCode };
}

export function formatDesktopSshConnectionError(
  error: unknown,
  resolve: MessageResolver = mSource,
): string {
  const fallback = resolve(msg("Failed to connect SSH host."));
  const rawMessage =
    error instanceof Error ? (thrownErrorMessage(error, resolve) ?? error.message) : fallback;
  const withoutIpcPrefix = rawMessage.replace(
    /^Error invoking remote method 'desktop:pair-ssh-environment':\s*/u,
    "",
  );
  const withoutTaggedErrorPrefix = withoutIpcPrefix.replace(/^Ssh[A-Za-z]+Error:\s*/u, "");
  return withoutTaggedErrorPrefix.trim() || fallback;
}

/** A loopback server advertises a direct endpoint only once its Tailscale Serve URL answers. */
export function isServerNetworkAccessible(input: {
  readonly authPolicy: ServerAuthPolicy | null;
  readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
}): boolean {
  if (input.authPolicy === "remote-reachable") return true;
  return input.authPolicy === "loopback-browser" && (input.directEndpoints?.length ?? 0) > 0;
}

/** What Sharing & access shows for an environment behind its gateway; nothing when it isn't. */
export function gatewayAccessSections(input: {
  readonly gateway: boolean;
  readonly connected: boolean;
  readonly canReadAccess: boolean;
}) {
  const { gateway, connected, canReadAccess } = input;
  return {
    waitingNote: gateway && !connected,
    noAccessNote: gateway && connected && !canReadAccess,
    remoteAccess: gateway && connected && canReadAccess,
    devices: gateway && canReadAccess,
  };
}
