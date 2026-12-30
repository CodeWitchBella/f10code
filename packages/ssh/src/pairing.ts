import type {
  DesktopSshEnvironmentTarget,
  DesktopSshPairFailureStep,
  DesktopSshPairResult,
} from "@t3tools/contracts/ipc";
import {
  DEFAULT_RTC_NTFY_URL,
  DEFAULT_RTC_STUN_URL,
  RtcDeviceLabel,
  RtcSignalingFailureCategory,
} from "@t3tools/contracts/rtc";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type SshAuthSecrets, runWithSshAuth } from "./authRetry.ts";
import {
  parseSshConfigOutput,
  parseSshResolveOutput,
  runSshCommand,
  shellSingleQuote,
} from "./command.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";
import {
  describeHostKey,
  pinHostKeyArgs,
  readKnownHostsText,
  readRecordedHostKeys,
  recordHostKeyArgs,
  requireAuthorityArgs,
  type SshHostKey,
  type SshHostKeyDescription,
} from "./hostKey.ts";

const SCRIPT_TIMEOUT_MS = 90_000;
const MAX_REMOTE_OUTPUT_LENGTH = 64 * 1024;
const MAX_REMOTE_DETAIL_LENGTH = 500;

/** The remote access settings an environment shares with the others on the same ntfy server. */
export interface RemoteAccessSettings {
  readonly ntfyUrl: string;
  readonly ntfyToken: Redacted.Redacted<string>;
  readonly topicPrefix: string;
  readonly webAppUrl: string;
  /** Empty for none. */
  readonly stunUrl: string;
}

// In the order they are set. The prefix goes first: a remote with paired devices refuses a new
// one, and must do so before it loses the server those devices use. The token goes after the URL,
// which clears it.
const SETUP_KEYS = [
  "topic-prefix",
  "stun-url",
  "ntfy-url",
  "ntfy-token",
  "web-app-url",
  "remote-enabled",
] as const;
type SetupKey = (typeof SETUP_KEYS)[number];

/** A setting the remote will use: its own, or this machine's. */
export interface PlannedSetting {
  readonly value: string;
  readonly copied: boolean;
  /** The remote's own value that the copy replaces. */
  readonly replaces?: string;
}

/** What happens on the remote if the user agrees. Turning remote access on is part of every plan. */
export interface RemoteSetupPlan {
  /** The remote's `config get` output when it was planned; setup stops if it has changed. */
  readonly expectedConfig: string;
  readonly values: ReadonlyMap<SetupKey, Redacted.Redacted<string>>;
  readonly ntfyUrl: PlannedSetting;
  readonly ntfyToken: "none" | "kept" | "copied" | "replaced" | "removed";
  readonly topicPrefix: PlannedSetting;
  readonly webAppUrl: PlannedSetting;
  readonly stunUrl: PlannedSetting;
}

/** What the user is asked before anything on the remote changes. */
export interface RemoteSetupProposal {
  /** The account ssh really signs in to, from its own configuration. */
  readonly connection: DesktopSshEnvironmentTarget;
  readonly plan: RemoteSetupPlan;
  /** Whether any of this machine's settings go to the remote. */
  readonly copies: boolean;
  /** The key of the server that gets the settings. Set whenever `copies` is. */
  readonly hostKey?: SshHostKeyDescription;
}

/** Why a setup the remote needs doesn't happen: the user said no, or did so a moment ago. */
export type SetupRefusal = Extract<
  DesktopSshPairResult,
  { readonly type: "setup-cancelled" | "setup-paused" }
>;

type RemotePairOutcome =
  | Exclude<
      DesktopSshPairResult,
      { readonly type: "busy" | SetupRefusal["type"] | "ssh-password-prompt-cancelled" }
    >
  | { readonly type: "needs-setup"; readonly plan: RemoteSetupPlan };

// With a space in it, no value can end the heredoc early: `isPlainValue` refuses whitespace.
const HEREDOC_END = "F10 END";

const setupScript = (plan: RemoteSetupPlan) => `
  if [ "$config" != ${shellSingleQuote(plan.expectedConfig)} ]; then
    say config-changed
    return 0
  fi
${SETUP_KEYS.flatMap((key) => {
  const value = plan.values.get(key);
  return value === undefined
    ? []
    : [`  set_key ${key} <<'${HEREDOC_END}' || return 0\n${Redacted.value(value)}\n${HEREDOC_END}`];
}).join("\n")}
`;

const isDeviceLabel = Schema.is(RtcDeviceLabel);

/**
 * Sent on ssh's stdin, so neither machine has the settings or the link in a command line. The
 * gateway writes the link straight to stdout; the script never holds it. It exits 0 whatever
 * happened, so a nonzero exit is ssh's.
 */
export function buildRemotePairScript(input: {
  readonly label?: string | undefined;
  readonly setup?: RemoteSetupPlan | undefined;
}): string {
  const label = isDeviceLabel(input.label) ? input.label : undefined;
  // The gateway's CLI reads a value that starts with `-` as a missing one.
  const labelArgs =
    label === undefined || label.startsWith("-") ? "" : ` --label ${shellSingleQuote(label)}`;
  return `main() {
  LC_ALL=C
  export LC_ALL
  say() { printf '\\n@@f10-ssh:%s@@\\n' "$1"; }
  fail() { say "failed-$1"; printf '%s\\n' "$2"; }
  set_key() {
    if ! error=$("$gateway" config set "$1" --stdin 2>&1 >/dev/null); then
      fail "$1" "$error"
      return 1
    fi
    say "set-$1"
  }

  gateway=
  for candidate in /usr/lib/f10code-server/f10-gateway "\${T3CODE_HOME:-$HOME/${HOME_DIRECTORY_NAME}}/gateway/bin/f10-gateway" "$HOME/${HOME_DIRECTORY_NAME}/gateway/bin/f10-gateway"; do
    if [ -x "$candidate" ]; then
      gateway=$candidate
      break
    fi
  done
  if [ -z "$gateway" ]; then
    say not-installed
    uname -s
    uname -m
    if [ -d "\${T3CODE_HOME:-$HOME/${HOME_DIRECTORY_NAME}}" ]; then echo outdated; else echo absent; fi
    sed -n 's/^ID=//p' /etc/os-release 2>/dev/null
    return 0
  fi

  if ! config=$("$gateway" config get 2>&1); then
    fail config "$config"
    return 0
  fi
${input.setup === undefined ? "" : setupScript(input.setup)}
  config=$("$gateway" config get 2>&1)
  say config
  printf '%s\\n' "$config"
  if ! status=$("$gateway" status --json 2>&1); then
    fail status "$status"
    return 0
  fi
  ready=yes
  case $status in *'"enabled":true'*) ;; *) ready= ;; esac
  case $status in *'"configured":true'*) ;; *) ready= ;; esac
  if [ -z "$ready" ]; then
    say status
    printf '%s\\n' "$status"
    return 0
  fi
  say pair
  if ! "$gateway" pair --json --ttl 5m${labelArgs} 2>&1; then
    say pair-failed
    return 0
  fi
  # The link's mailbox is what makes the gateway connect to ntfy.
  tries=0
  while [ "$tries" -lt 10 ]; do
    status=$("$gateway" status --json 2>&1)
    case $status in *'"subscription":"live"'*) break ;; esac
    tries=$((tries + 1))
    sleep 1
  done
  say status
  printf '%s\\n' "$status"
}
main </dev/null
exit 0
`;
}

const SECTION = /^@@f10-ssh:([a-z-]+)@@$/u;

function parseSections(stdout: string): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  let name: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (name !== undefined && !sections.has(name)) {
      sections.set(name, lines.join("\n").replace(/\n+$/u, ""));
    }
    lines = [];
  };
  for (const line of stdout.split(/\r?\n/u)) {
    const next = SECTION.exec(line)?.[1];
    if (next === undefined) {
      lines.push(line);
      continue;
    }
    flush();
    name = next;
  }
  flush();
  return sections;
}

/** The remote's own words for an error, safe to show: one short line, no control characters. */
const remoteDetail = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, MAX_REMOTE_DETAIL_LENGTH);

const PairOutput = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(8_192)) }),
);
const decodePairOutput = Schema.decodeUnknownOption(PairOutput);

const StatusOutput = Schema.fromJsonString(
  Schema.Struct({
    enabled: Schema.Boolean,
    configured: Schema.Boolean,
    subscription: Schema.String,
    lastFailure: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          category: Schema.String,
          httpStatus: Schema.optionalKey(Schema.NullOr(Schema.Int)),
        }),
      ),
    ),
  }),
);
const decodeStatusOutput = Schema.decodeUnknownOption(StatusOutput);
const isFailureCategory = Schema.is(RtcSignalingFailureCategory);

const configValue = (config: string, key: SetupKey): string =>
  config
    .split("\n")
    .find((line) => line.startsWith(`${key} = `))
    ?.slice(key.length + 3)
    .trim() ?? "";

/** One line with nothing hidden: what the user confirms is exactly what the remote gets. */
const isPlainValue = (value: string) => value !== "" && !/[\s\p{Cc}\p{Cf}]/u.test(value);

const kept = (config: string, key: SetupKey): PlannedSetting => ({
  value: remoteDetail(configValue(config, key)),
  copied: false,
});

const copied = (value: string, replaces = ""): PlannedSetting => ({
  value,
  copied: true,
  ...(replaces === "" || replaces === value ? {} : { replaces: remoteDetail(replaces) }),
});

/**
 * What to change so the remote can be paired with, or null when this machine lacks the settings.
 * Settings the remote already has stay; the ntfy server, its token and its topic prefix go
 * together, because the token and prefix only mean something on that server.
 */
function planRemoteSetup(
  config: string,
  local: RemoteAccessSettings | null,
): RemoteSetupPlan | null {
  const values = new Map<SetupKey, Redacted.Redacted<string>>();
  const remoteUrl = configValue(config, "ntfy-url");
  const remotePrefix = configValue(config, "topic-prefix");
  const remoteToken = configValue(config, "ntfy-token") === "(set)";
  let ntfyUrl = kept(config, "ntfy-url");
  let ntfyToken: RemoteSetupPlan["ntfyToken"] = remoteToken ? "kept" : "none";
  let topicPrefix = kept(config, "topic-prefix");
  let webAppUrl = kept(config, "web-app-url");
  let stunUrl = kept(config, "stun-url");
  if (remoteUrl === "" || remotePrefix === "") {
    if (local === null || !isPlainValue(local.ntfyUrl) || !isPlainValue(local.topicPrefix))
      return null;
    const token = Redacted.value(local.ntfyToken);
    if (token !== "" && !isPlainValue(token)) return null;
    // Out of the box a server names the default ntfy, which nobody chose.
    const chosenUrl = remoteUrl === DEFAULT_RTC_NTFY_URL && !remoteToken ? "" : remoteUrl;
    values.set("ntfy-url", Redacted.make(local.ntfyUrl));
    values.set("ntfy-token", local.ntfyToken);
    values.set("topic-prefix", Redacted.make(local.topicPrefix));
    ntfyUrl = copied(local.ntfyUrl, chosenUrl);
    topicPrefix = copied(local.topicPrefix, remotePrefix);
    if (token !== "") ntfyToken = remoteToken ? "replaced" : "copied";
    else if (remoteToken) ntfyToken = "removed";
    if (
      configValue(config, "stun-url") === DEFAULT_RTC_STUN_URL &&
      local.stunUrl !== DEFAULT_RTC_STUN_URL
    ) {
      if (local.stunUrl !== "" && !isPlainValue(local.stunUrl)) return null;
      values.set("stun-url", Redacted.make(local.stunUrl));
      stunUrl = copied(local.stunUrl);
    }
  }
  if (configValue(config, "web-app-url") === "") {
    if (local === null || !isPlainValue(local.webAppUrl)) return null;
    values.set("web-app-url", Redacted.make(local.webAppUrl));
    webAppUrl = copied(local.webAppUrl);
  }
  values.set("remote-enabled", Redacted.make("true"));
  return { expectedConfig: config, values, ntfyUrl, ntfyToken, topicPrefix, webAppUrl, stunUrl };
}

/** More than turning remote access on. */
const copiesSettings = (plan: RemoteSetupPlan) => plan.values.size > 1;

function describeFailure(
  sections: ReadonlyMap<string, string>,
  setup: RemoteSetupPlan | undefined,
): RemotePairOutcome | null {
  for (const [section, text] of sections) {
    if (!section.startsWith("failed-")) continue;
    if (text.includes("F10 is not running")) return { type: "not-running" };
    const step = section.slice("failed-".length);
    const token = setup?.values.get("ntfy-token");
    const secret = token === undefined ? "" : Redacted.value(token);
    return {
      type: "failed",
      step: (SETUP_KEYS as ReadonlyArray<string>).includes(step)
        ? "setup"
        : ("status" satisfies DesktopSshPairFailureStep),
      detail: remoteDetail(secret === "" ? text : text.replaceAll(secret, "[redacted]")),
      partlySetUp: [...sections.keys()].some((name) => name.startsWith("set-")),
    };
  }
  return null;
}

export function readRemotePairOutput(
  stdout: string,
  local: RemoteAccessSettings | null,
  setup?: RemoteSetupPlan,
): RemotePairOutcome {
  const sections = parseSections(stdout);
  const partlySetUp = [...sections.keys()].some((name) => name.startsWith("set-"));

  const notInstalled = sections.get("not-installed");
  if (notInstalled !== undefined) {
    const [os = "", machine = "", home = "", id = ""] = notInstalled.split("\n");
    const distro = id.trim();
    // Agents run only in VMs, so F10 publishes servers only for what those run on.
    const supported =
      os === "Linux" && ["x86_64", "amd64", "aarch64", "arm64"].includes(machine.trim());
    return {
      type: "not-installed",
      outdated: home === "outdated",
      platform: !supported
        ? "unsupported"
        : distro === "ubuntu" || distro === "fedora"
          ? distro
          : "linux",
    };
  }
  const failure = describeFailure(sections, setup);
  if (failure !== null) return failure;

  const config = sections.get("config") ?? "";
  const pair = sections.get("pair");
  if (sections.has("pair-failed")) {
    return pair?.includes("(policy)") === true
      ? { type: "refused-by-policy" }
      : { type: "failed", step: "pair", detail: remoteDetail(pair ?? ""), partlySetUp };
  }
  const status = Option.getOrUndefined(decodeStatusOutput(sections.get("status")));
  if (pair !== undefined) {
    const link = Option.getOrUndefined(decodePairOutput(pair));
    // Never quote what came back: it may hold the link.
    if (link === undefined) return { type: "failed", step: "pair", detail: "", partlySetUp };
    if (status !== undefined && status.subscription !== "live") {
      const category = status.lastFailure?.category;
      const httpStatus = status.lastFailure?.httpStatus;
      return {
        type: "ntfy-unreachable",
        ntfyUrl: remoteDetail(configValue(config, "ntfy-url")),
        remoteSetUp: setup !== undefined,
        ...(isFailureCategory(category) ? { category } : {}),
        ...(typeof httpStatus === "number" ? { httpStatus } : {}),
      };
    }
    return { type: "paired", pairingLink: link.url, remoteSetUp: setup !== undefined };
  }
  if (sections.has("config-changed")) return { type: "remote-changed" };
  if (status === undefined) {
    return { type: "failed", step: "status", detail: "", partlySetUp };
  }
  // Turned on and complete, yet reported off: only a managed policy does that.
  if (configValue(config, "remote-enabled") === "true" && planRemoteSetup(config, null) !== null) {
    return { type: "refused-by-policy" };
  }
  const plan = planRemoteSetup(config, local);
  return plan === null
    ? { type: "desktop-not-set-up", canSetUpDesktop: true }
    : { type: "needs-setup", plan };
}

interface PairOverSshInput {
  readonly secrets: SshAuthSecrets;
  readonly local: RemoteAccessSettings | null;
  readonly label?: string | undefined;
}

const runPairScript = Effect.fn("ssh/pairing.runPairScript")(function* (
  target: DesktopSshEnvironmentTarget,
  input: PairOverSshInput,
  options: {
    readonly setup?: RemoteSetupPlan;
    readonly hostKeyArgs?: ReadonlyArray<string>;
  } = {},
) {
  const { setup, hostKeyArgs } = options;
  const script = buildRemotePairScript({ label: input.label, setup });
  const { stdout, stderr } = yield* runWithSshAuth(target, input.secrets, (auth) =>
    runSshCommand(target, {
      ...auth,
      ...(hostKeyArgs === undefined ? {} : { preHostArgs: hostKeyArgs }),
      remoteCommandArgs: ["sh", "-s"],
      stdin: script,
      timeoutMs: SCRIPT_TIMEOUT_MS,
      maxOutputLength: MAX_REMOTE_OUTPUT_LENGTH,
      sensitiveStdout: true,
    }),
  );
  return { outcome: readRemotePairOutput(stdout, input.local, setup), stderr };
});

const hostKeyError = (message: string) =>
  new SshCommandError({ command: ["ssh"], exitCode: null, stderr: "", message });

const isSshCommandError = Schema.is(SshCommandError);

const MAX_TARGET_NAME_LENGTH = 255;
/** Blank, invisible or stacked characters, which could move or hide the text around a name. */
const UNREADABLE = /[\s\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]|\p{M}{3}/u;

/** The caller chose these names and the user reads them in the confirmation. */
const refuseUnreadableTarget = ({ alias, hostname, username }: DesktopSshEnvironmentTarget) =>
  [alias, hostname, username ?? ""].some(
    (name) => name.length > MAX_TARGET_NAME_LENGTH || UNREADABLE.test(name),
  )
    ? new SshInvalidTargetError({
        message: `The SSH host and user name can't contain spaces or invisible characters, or be longer than ${MAX_TARGET_NAME_LENGTH} characters.`,
      })
    : Effect.void;

// `ssh -G` prints the paths expanded, separated by spaces, and doesn't quote spaces in them.
const knownHostsFiles = (config: ReadonlyMap<string, string>) =>
  ["userknownhostsfile", "globalknownhostsfile"].flatMap((option) =>
    (config.get(option) ?? "").split(/ (?=\/|[a-z]:)/iu).filter((file) => file !== ""),
  );

/** Whether ssh reaches this very key by trusting a certificate authority `knownHosts` lists. */
const isSignedByAuthority = Effect.fn("ssh/pairing.isSignedByAuthority")(function* (
  target: DesktopSshEnvironmentTarget,
  secrets: SshAuthSecrets,
  hostKey: SshHostKey,
  knownHosts: string,
) {
  const marker = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const preHostArgs = yield* requireAuthorityArgs(hostKey, knownHosts, marker);
  if (preHostArgs === null) return false;
  return yield* runWithSshAuth(target, secrets, (auth) =>
    runSshCommand(target, {
      ...auth,
      preHostArgs,
      remoteCommandArgs: ["true"],
      maxOutputLength: MAX_REMOTE_OUTPUT_LENGTH,
    }),
  ).pipe(
    Effect.map(({ stderr }) => readRecordedHostKeys(marker, stderr).at(-1)?.key === hostKey.key),
    Effect.catchIf(isSshCommandError, () => Effect.succeed(false)),
  );
});

/**
 * Asks F10 on `target` for a pairing link. A remote without remote access is asked again for what
 * it would need, and changed only once `confirmSetup` agrees, on a connection that must reach the
 * same host key.
 */
export const pairOverSsh = Effect.fn("ssh/pairing.pairOverSsh")(function* <E, R>(
  target: DesktopSshEnvironmentTarget,
  input: PairOverSshInput & {
    /** The user's `known_hosts`, where ssh itself doesn't use it. */
    readonly knownHosts?: string | undefined;
    /** Null once the user agreed. */
    readonly confirmSetup: (
      proposal: RemoteSetupProposal,
    ) => Effect.Effect<SetupRefusal | null, E, R>;
  },
) {
  yield* refuseUnreadableTarget(target);
  const resolved = yield* runSshCommand(target, { preHostArgs: ["-G"] });
  const config = parseSshConfigOutput(resolved.stdout);
  // Before the first connection: with `StrictHostKeyChecking accept-new`, that adds a new key.
  const knownHosts = yield* readKnownHostsText(
    input.knownHosts === undefined ? knownHostsFiles(config) : [input.knownHosts],
  );

  const asked = yield* runPairScript(target, input);
  if (asked.outcome.type !== "needs-setup") return asked.outcome;

  // Windows has no /bin/sh for the command that reads and checks the key. Its desktop has no
  // settings to copy either.
  const pinned = (yield* HostProcess.Platform) !== "win32";
  // The check below takes the place of the user's own command, which may be all that knows the host.
  if (pinned && (config.get("knownhostscommand") ?? "none") !== "none") {
    return { type: "known-hosts-command" as const };
  }
  const random = yield* SecureRandom.SecureRandom;
  const marker = yield* random.uuidV4();
  const { outcome, stderr } = yield* runPairScript(
    target,
    input,
    pinned ? { hostKeyArgs: recordHostKeyArgs(marker) } : {},
  );
  if (outcome.type !== "needs-setup") return outcome;
  const { plan } = outcome;
  const hostKeys = readRecordedHostKeys(marker, stderr);
  const accepted = hostKeys.at(-1);
  const copies = copiesSettings(plan);
  let hostKey: SshHostKeyDescription | null =
    copies && accepted !== undefined ? yield* describeHostKey(accepted, knownHosts) : null;
  if ((pinned && accepted === undefined) || (copies && hostKey === null)) {
    return yield* hostKeyError(
      "Could not read the server's host key, so nothing was changed there.",
    );
  }
  if (
    hostKey !== null &&
    accepted !== undefined &&
    hostKey.trust !== "trusted" &&
    hostKey.trust !== "revoked" &&
    (yield* isSignedByAuthority(target, input.secrets, accepted, knownHosts))
  ) {
    hostKey = { ...hostKey, trust: "authority" };
  }
  const refusal = yield* input.confirmSetup({
    connection: parseSshResolveOutput(target.alias, resolved.stdout),
    plan,
    copies,
    ...(hostKey === null ? {} : { hostKey }),
  });
  if (refusal !== null) return refusal;

  const changedKey = yield* random.uuidV4();
  return yield* runPairScript(target, input, {
    setup: plan,
    ...(pinned ? { hostKeyArgs: pinHostKeyArgs(hostKeys, changedKey) } : {}),
  }).pipe(
    Effect.map(({ outcome: applied }) =>
      applied.type === "needs-setup"
        ? { type: "failed" as const, step: "setup" as const, detail: "", partlySetUp: true }
        : applied,
    ),
    Effect.catchIf(isSshCommandError, (error) =>
      error.stderr.includes(changedKey)
        ? hostKeyError(
            "The server's host key changed after you confirmed, so nothing was sent to it.",
          )
        : Effect.succeed({
            type: "failed" as const,
            step: "setup" as const,
            detail: remoteDetail(error.message),
            // ssh can't say how far the script got.
            partlySetUp: true,
          }),
    ),
  );
});
