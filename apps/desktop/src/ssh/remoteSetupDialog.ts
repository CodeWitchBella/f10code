import type { SshHostKeyDescription } from "@t3tools/ssh/hostKey";
import type { PlannedSetting, RemoteSetupProposal, SetupRefusal } from "@t3tools/ssh/pairing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";

const DEFAULT_SSH_PORT = 22;

const MAX_SHOWN_LENGTH = 80;

// The window chose the target, and ssh config or the remote the rest: none may break the layout or
// push the lines around it out of view. A cut keeps both ends.
const plain = (text: string) => {
  const line = text
    .replace(/[\s\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]+/gu, " ")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .trim();
  if (line.length <= MAX_SHOWN_LENGTH) return line;
  const half = (MAX_SHOWN_LENGTH - 2) / 2;
  return `${line.slice(0, half)}…${line.slice(-half)}`;
};

function connectionLines({ alias, hostname, username, port }: RemoteSetupProposal["connection"]) {
  const host = plain(hostname);
  const address =
    port === null || port === DEFAULT_SSH_PORT
      ? host
      : `${host.includes(":") ? `[${host}]` : host}:${port}`;
  return {
    host,
    lines: [
      m(msg`Server: ${{ address }}`),
      ...(username === null ? [] : [m(msg`User: ${{ user: plain(username) }}`)]),
      ...(alias === hostname ? [] : [m(msg`Entered as: ${{ name: plain(alias) }}`)]),
    ],
  };
}

function settingLine(name: string, setting: PlannedSetting) {
  const value = setting.value === "" ? m(msg("none")) : plain(setting.value);
  if (!setting.copied) return m(msg`${{ name }}: ${{ value }} (already set there)`);
  return setting.replaces === undefined
    ? m(msg`${{ name }}: ${{ value }} (copied from this computer)`)
    : m(
        msg`${{ name }}: ${{ value }} (copied from this computer, replaces ${{ replaced: plain(setting.replaces) }})`,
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
    case "authority":
      return [line, m(msg("A certificate authority this computer trusts vouches for this key."))];
    case "other-type":
      return [
        line,
        m(
          msg(
            "This computer's known_hosts knows this server only by another type of key. Compare this one with the server's real key: whoever runs this server gets the settings.",
          ),
        ),
      ];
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
  const { host, lines } = connectionLines(connection);
  const suspicious = hostKey?.trust === "different" || hostKey?.trust === "revoked";
  return {
    confirmId: 1,
    options: {
      type: suspicious ? "warning" : "question",
      message: copies
        ? m(msg`Copy remote access settings to ${{ server: host }} and turn it on there?`)
        : m(msg`Turn on remote access on ${{ server: host }}?`),
      detail: [
        ...lines,
        ...(hostKey === undefined ? [] : hostKeyLines(hostKey)),
        "",
        settingLine(m(msg("ntfy server")), plan.ntfyUrl),
        tokenLine(plan.ntfyToken),
        settingLine(m(msg("Topic prefix")), plan.topicPrefix),
        settingLine(m(msg("STUN server")), plan.stunUrl),
        settingLine(m(msg("Web app")), plan.webAppUrl),
        "",
        m(
          msg`Any device with a pairing link from ${{ server: host }} can then connect to it from anywhere.`,
        ),
      ].join("\n"),
      buttons: [m(msg("Cancel")), copies ? m(msg("Copy settings and turn on")) : m(msg("Turn on"))],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    },
  };
}

/** How long the next question waits after the first, second and every later Cancel in a row. */
const CANCEL_PAUSES_MS = [10_000, 30_000, 120_000];

/**
 * Asks in the main process: the window may be compromised, so it neither answers this nor sees
 * what it would answer. After a Cancel it isn't asked again at once, for any host, so a window
 * can't put the question up until someone agrees.
 */
export const makeConfirmSetup = Effect.gen(function* () {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const windows = yield* ElectronWindow.ElectronWindow;
  let cancelled = 0;
  let askAgainAt = 0;

  return Effect.fn("desktop.ssh.confirmSetup")(function* (proposal: RemoteSetupProposal) {
    const wait = askAgainAt - (yield* Clock.currentTimeMillis);
    if (wait > 0) {
      return {
        type: "setup-paused",
        retryAfterSeconds: Math.ceil(wait / 1000),
      } satisfies SetupRefusal;
    }
    const { options, confirmId } = remoteSetupDialog(proposal);
    const owner = Option.getOrUndefined(yield* windows.currentMainOrFirst);
    const agreed = yield* dialog.showMessageBox(options, owner).pipe(
      Effect.map(({ response }) => response === confirmId),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not ask about setting up remote access over SSH.", { cause }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (agreed) {
      cancelled = 0;
      return null;
    }
    const pause = CANCEL_PAUSES_MS[Math.min(cancelled, CANCEL_PAUSES_MS.length - 1)]!;
    cancelled += 1;
    askAgainAt = (yield* Clock.currentTimeMillis) + pause;
    return { type: "setup-cancelled" } satisfies SetupRefusal;
  });
});
