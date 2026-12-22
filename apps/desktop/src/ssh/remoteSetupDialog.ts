import type { PlannedSetting, RemoteSetupProposal } from "@t3tools/ssh/pairing";
import type { SshHostKeyDescription } from "@t3tools/ssh/hostKey";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

const DEFAULT_SSH_PORT = 22;

// The window chose the target, and ssh config or the remote the rest: none may break the layout.
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();

function connectionNames({ alias, hostname, username, port }: RemoteSetupProposal["connection"]) {
  const host =
    port === null || port === DEFAULT_SSH_PORT
      ? hostname
      : `${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
  const address = plain(username === null ? host : `${username}@${host}`);
  const server = plain(alias);
  return { server: server === "" ? plain(hostname) : server, address };
}

function settingLine(name: string, setting: PlannedSetting) {
  const value = setting.value === "" ? m(msg("none")) : setting.value;
  if (!setting.copied) return m(msg`${{ name }}: ${{ value }} (already set there)`);
  return setting.replaces === undefined
    ? m(msg`${{ name }}: ${{ value }} (copied from this computer)`)
    : m(
        msg`${{ name }}: ${{ value }} (copied from this computer, replaces ${{ replaced: setting.replaces }})`,
      );
}

function tokenLine(token: RemoteSetupProposal["plan"]["ntfyToken"]) {
  switch (token) {
    case "copied":
      return m(msg("ntfy access token: included, copied from this computer"));
    case "replaced":
      return m(msg("ntfy access token: included, replaces the one set there"));
    case "removed":
      return m(msg("ntfy access token: removed there, because this computer uses none"));
    case "kept":
      return m(msg("ntfy access token: already set there"));
    case "none":
      return m(msg("ntfy access token: none"));
  }
}

function hostKeyLines({ type, fingerprint, trust }: SshHostKeyDescription) {
  const line = m(msg`Host key: ${{ type }} ${{ fingerprint }}`);
  switch (trust) {
    case "trusted":
      return [m(msg`${{ hostKey: line }} (trusted by this computer)`)];
    case "different":
      return [
        line,
        m(
          msg(
            "WARNING: this computer's known_hosts has a different key for this server. It may have been reinstalled, or someone may be intercepting the connection. Continue only if you know why the key changed.",
          ),
        ),
      ];
    case "revoked":
      return [
        line,
        m(
          msg(
            "WARNING: this computer's known_hosts marks this key as revoked. Don't continue unless you know why.",
          ),
        ),
      ];
    default:
      return [
        line,
        m(
          msg("Compare it with the server's real key: whoever runs this server gets the settings."),
        ),
      ];
  }
}

/** The question asked before anything on a server changes; Cancel is the default answer. */
export function remoteSetupDialog({ connection, plan, copies, hostKey }: RemoteSetupProposal): {
  readonly options: Electron.MessageBoxOptions;
  readonly confirmId: number;
} {
  const { server, address } = connectionNames(connection);
  const suspicious = hostKey?.trust === "different" || hostKey?.trust === "revoked";
  return {
    confirmId: 1,
    options: {
      type: suspicious ? "warning" : "question",
      message: copies
        ? m(msg`Copy remote access settings to ${{ server }} and turn it on there?`)
        : m(msg`Turn on remote access on ${{ server }}?`),
      detail: [
        m(msg`Server: ${{ address }}`),
        ...(hostKey === undefined ? [] : hostKeyLines(hostKey)),
        "",
        settingLine(m(msg("ntfy server")), plan.ntfyUrl),
        tokenLine(plan.ntfyToken),
        settingLine(m(msg("Topic prefix")), plan.topicPrefix),
        settingLine(m(msg("STUN server")), plan.stunUrl),
        settingLine(m(msg("Web app")), plan.webAppUrl),
        "",
        m(
          msg`Any device with a pairing link from ${{ server }} can then connect to it from anywhere.`,
        ),
      ].join("\n"),
      buttons: [m(msg("Cancel")), copies ? m(msg("Copy settings and turn on")) : m(msg("Turn on"))],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    },
  };
}
