import type {
  DesktopSshEnvironmentTarget,
  DesktopSshPairFailureStep,
  DesktopSshPairResult,
  DesktopSshRemoteSetupChange,
} from "@t3tools/contracts";
import {
  DEFAULT_RTC_NTFY_URL,
  RtcDeviceLabel,
  RtcSignalingFailureCategory,
} from "@t3tools/contracts";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type SshAuthSecrets, runWithSshAuth } from "./authRetry.ts";
import { runSshCommand, shellSingleQuote } from "./command.ts";

const SCRIPT_TIMEOUT_MS = 90_000;
const MAX_REMOTE_OUTPUT_LENGTH = 64 * 1024;
const MAX_REMOTE_DETAIL_LENGTH = 500;

/** The remote access settings an environment shares with the others on the same ntfy server. */
export interface RemoteAccessSettings {
  readonly ntfyUrl: string;
  readonly ntfyToken: Redacted.Redacted<string>;
  readonly topicPrefix: string;
  readonly webAppUrl: string;
}

const SETUP_KEYS = [
  "ntfy-url",
  "ntfy-token",
  "topic-prefix",
  "web-app-url",
  "remote-enabled",
] as const;
type SetupKey = (typeof SETUP_KEYS)[number];

/** What the user confirms before anything on the remote changes. */
export interface RemoteSetupPlan {
  /** The remote's `config get` output when it was planned; setup stops if it has changed. */
  readonly expectedConfig: string;
  readonly values: ReadonlyMap<SetupKey, Redacted.Redacted<string>>;
  readonly changes: ReadonlyArray<DesktopSshRemoteSetupChange>;
}

export type RemotePairOutcome =
  | Exclude<
      DesktopSshPairResult,
      { readonly type: "needs-setup" | "ssh-password-prompt-cancelled" }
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
export const remoteDetail = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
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

const replaced = (from: string, to: string) =>
  from === "" || from === to ? {} : { from: remoteDetail(from) };

/**
 * What to change so the remote can be paired with, or null when this machine lacks the settings.
 * Settings the remote already has stay; the ntfy server, its token and its topic prefix go
 * together, because the token and prefix only mean something on that server.
 */
export function planRemoteSetup(
  config: string,
  local: RemoteAccessSettings | null,
): RemoteSetupPlan | null {
  const values = new Map<SetupKey, Redacted.Redacted<string>>();
  const changes: Array<DesktopSshRemoteSetupChange> = [];
  const remoteUrl = configValue(config, "ntfy-url");
  const remotePrefix = configValue(config, "topic-prefix");
  const remoteToken = configValue(config, "ntfy-token") === "(set)";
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
    changes.push({ setting: "ntfy-url", to: local.ntfyUrl, ...replaced(chosenUrl, local.ntfyUrl) });
    changes.push({
      setting: "topic-prefix",
      to: local.topicPrefix,
      ...replaced(remotePrefix, local.topicPrefix),
    });
    if (token !== "" || remoteToken) {
      changes.push({
        setting: "ntfy-token",
        action: token === "" ? "remove" : remoteToken ? "replace" : "copy",
      });
    }
  }
  if (configValue(config, "web-app-url") === "") {
    if (local === null || !isPlainValue(local.webAppUrl)) return null;
    values.set("web-app-url", Redacted.make(local.webAppUrl));
    changes.push({ setting: "web-app-url", to: local.webAppUrl });
  }
  values.set("remote-enabled", Redacted.make("true"));
  return { expectedConfig: config, values, changes };
}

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
    const supported =
      os === "Linux" && ["x86_64", "amd64", "aarch64", "arm64"].includes(machine.trim());
    return {
      type: "not-installed",
      outdated: home === "outdated",
      platform: !supported ? "unsupported" : id.trim() === "ubuntu" ? "ubuntu" : "linux",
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
        ...(isFailureCategory(category) ? { category } : {}),
        ...(typeof httpStatus === "number" ? { httpStatus } : {}),
      };
    }
    return { type: "paired", pairingLink: link.url };
  }
  if (sections.has("config-changed")) return { type: "remote-changed" };
  if (status === undefined) {
    return { type: "failed", step: "status", detail: "", partlySetUp };
  }
  // Turned on and complete, yet reported off: only a managed policy does that.
  if (
    configValue(config, "remote-enabled") === "true" &&
    planRemoteSetup(config, null)?.changes.length === 0
  ) {
    return { type: "refused-by-policy" };
  }
  const plan = planRemoteSetup(config, local);
  return plan === null ? { type: "desktop-not-set-up" } : { type: "needs-setup", plan };
}

/** Asks F10 on `target` for a pairing link, after `setup` if the user confirmed one. */
export const pairOverSsh = Effect.fn("ssh/pairing.pairOverSsh")(function* (
  target: DesktopSshEnvironmentTarget,
  input: {
    readonly secrets: SshAuthSecrets;
    readonly local: RemoteAccessSettings | null;
    readonly label?: string | undefined;
    readonly setup?: RemoteSetupPlan | undefined;
  },
) {
  const script = buildRemotePairScript(input);
  const { stdout } = yield* runWithSshAuth(target, input.secrets, (auth) =>
    runSshCommand(target, {
      ...auth,
      remoteCommandArgs: ["sh", "-s"],
      stdin: script,
      timeoutMs: SCRIPT_TIMEOUT_MS,
      maxOutputLength: MAX_REMOTE_OUTPUT_LENGTH,
      sensitiveStdout: true,
    }),
  );
  return readRemotePairOutput(stdout, input.local, input.setup);
});
