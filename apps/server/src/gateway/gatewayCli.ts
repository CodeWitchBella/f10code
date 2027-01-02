// The host CLI asking f10-gateway directly (`pair --json`, `status --json`), never the fenced
// server: what these print comes from the gateway, so Node can't steer pairing or hide the fence
// level. Shapes: `nix/f10-rtc-native/gateway/src/cli/json.rs` and its fixture.
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_RTC_NTFY_URL,
  DEFAULT_RTC_STUN_URL,
  RtcCreatePairingLinkResult,
} from "@t3tools/contracts/rtc";
import { RtcGatewayStatus, type RtcGatewayWarning } from "@t3tools/contracts/rtcAuth";
import { HOME_DIRECTORY_NAME, hostedWebAppUrl } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type SplitRtcPairingLink, splitRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Terminal from "effect/Terminal";
import * as CliError from "effect/cli/CliError";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { installedReleaseTrack } from "../cloud/releaseTrack.ts";
import { hostShellWord } from "../cli/invocation.ts";
import * as ProcessRunner from "../processRunner.ts";

/** Control and format characters (ANSI escapes, bidi overrides) could hide or fake a link. */
export const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "");

export class GatewayCliError extends Schema.TaggedError<GatewayCliError>()("GatewayCliError", {
  action: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `f10-gateway could not ${this.action}: ${printable(this.reason)}`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** The gateway ends a refusal with its code (`ClientError` in admin/client.rs). */
const isRefusal = (error: GatewayCliError, code: "invalid" | "policy") =>
  error.reason.endsWith(`(${code})`);

/** Nothing listens for this home (`ClientError::NotRunning`); packages/ssh reads the same words. */
export const isGatewayNotRunning = (error: { readonly reason: string }) =>
  error.reason.includes("F10 is not running");

export const describeHostedWebApp = (url: string) =>
  `Pairing links open in the web app the F10 team hosts, ${url}. Whoever runs that site could act as the browsers paired there. The desktop and Android apps take the same links without it.`;

/** Remote access isn't set up, so there is nothing a pairing link could lead to. */
export class RemoteAccessNotSetUpError extends Schema.TaggedError<RemoteAccessNotSetUpError>()(
  "RemoteAccessNotSetUpError",
  {
    missing: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.String),
    usesHostedServers: Schema.Boolean,
    /** Who learns IP addresses and connection times once remote access is on. */
    servers: Schema.String,
    /** The F10 team's web app, when setting this up makes pairing links open there. */
    hostedWebApp: Schema.optional(Schema.String),
    /** What the gateway answered instead of a link. */
    refusal: GatewayCliError,
  },
) {
  get forbiddenByPolicy(): boolean {
    return isRefusal(this.refusal, "policy");
  }

  override get message(): string {
    return [
      "This machine can't be paired with yet: remote access is not set up here.",
      ...this.missing.map((missing) => `  - ${missing}`),
      "",
      "The easiest way to set it up is F10 Code's desktop app on another computer: Settings → Environments → Add environment → SSH. It asks before it copies its own settings here.",
      "",
      "Or run this here, then `f10 pair` again:",
      ...this.commands.map((command) => `  ${command}`),
      ...(this.usesHostedServers
        ? [
            "",
            "Devices then find this machine through servers the F10 team runs (ntfy and STUN). Those see IP addresses and when you connect, never what is sent. To use your own, change ntfy-url and stun-url the same way first.",
          ]
        : []),
      ...(this.hostedWebApp === undefined ? [] : ["", describeHostedWebApp(this.hostedWebApp)]),
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** Turning remote access on stopped part of the way. */
export class RemoteAccessPartlySetUpError extends Schema.TaggedError<RemoteAccessPartlySetUpError>()(
  "RemoteAccessPartlySetUpError",
  {
    set: Schema.Array(Schema.String),
    notSet: Schema.Array(Schema.String),
    cause: GatewayCliError,
  },
) {
  override get message(): string {
    const list = (keys: ReadonlyArray<string>) => keys.join(", ") || "nothing";
    return [
      this.cause.message,
      "",
      `Set: ${list(this.set)}. Not set: ${list(this.notSet)}.`,
      ...(this.notSet.length === 0 ? [] : ["Run `f10 pair` again to set the rest."]),
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const REMOTE_TOPIC_PREFIX_BYTES = 9;

const decodePairJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RtcCreatePairingLinkResult)),
);
const decodeStatusJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RtcGatewayStatus)),
);

interface GatewayCommand {
  readonly gateway: string;
  readonly args: ReadonlyArray<string>;
  readonly timeout: Duration.Input;
  readonly stdin?: string;
}

interface GatewayTarget {
  readonly gateway: string;
  readonly stateDir: string;
}

const runGateway = Effect.fn("GatewayCli.run")(function* (action: string, input: GatewayCommand) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: input.gateway,
      args: input.args,
      timeout: input.timeout,
      stdin: input.stdin,
    })
    .pipe(
      Effect.mapError(
        (cause) => new GatewayCliError({ action, reason: `${input.gateway} did not run`, cause }),
      ),
    );
  if (result.code !== 0) {
    return yield* new GatewayCliError({
      action,
      reason: result.stderr.trim() || `${input.gateway} exited with ${String(result.code)}`,
    });
  }
  return result.stdout;
});

const runJson = Effect.fn("GatewayCli.runJson")(function* <A, E>(
  action: string,
  decode: (stdout: string) => Effect.Effect<A, E>,
  input: GatewayCommand,
) {
  const stdout = yield* runGateway(action, input);
  return yield* decode(stdout.trim()).pipe(
    Effect.mapError(
      (cause) => new GatewayCliError({ action, reason: "its answer was not understood", cause }),
    ),
  );
});

/** Where f10-gateway looks without `--state` (service.rs `default_state`). */
const defaultGatewayStateDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  const t3Home = (yield* HostProcess.Environment).T3CODE_HOME ?? "";
  return path.isAbsolute(t3Home)
    ? path.join(t3Home, "gateway")
    : path.join(yield* HostProcess.HomeDirectory, HOME_DIRECTORY_NAME, "gateway");
});

const setCommand = Effect.fn("GatewayCli.setCommand")(function* (input: GatewayTarget) {
  const stateDir =
    input.stateDir === (yield* defaultGatewayStateDir)
      ? ""
      : ` --state ${hostShellWord("linux", input.stateDir)}`;
  return (key: string, value: string) =>
    `${hostShellWord("linux", input.gateway)} config set ${key} ${value}${stateDir}`;
});

/** The gateway's settings, and which of them remote access still lacks. */
const readRemoteAccess = Effect.fn("GatewayCli.readRemoteAccess")(function* (input: GatewayTarget) {
  const text = yield* runGateway("read its settings", {
    gateway: input.gateway,
    args: ["config", "get", "--state", input.stateDir],
    timeout: Duration.seconds(5),
  });
  const config = new Map(
    text.split("\n").flatMap((line) => {
      const [, key, value] = /^([a-z-]+) = (.*)$/u.exec(line) ?? [];
      return key === undefined || value === undefined ? [] : [[key, value] as const];
    }),
  );
  // Hex: a value that starts with `-` would read as an option.
  const topicPrefix = Buffer.from(
    yield* (yield* SecureRandom.SecureRandom).randomBytes(REMOTE_TOPIC_PREFIX_BYTES),
  ).toString("hex");
  // The F10 team's web app reaches no other ntfy server.
  const hostedWebApp = ["", DEFAULT_RTC_NTFY_URL].includes(config.get("ntfy-url") ?? "")
    ? hostedWebAppUrl(yield* installedReleaseTrack((yield* Path.Path).dirname(input.stateDir)))
    : undefined;
  const lacking = [
    {
      key: "ntfy-url",
      missing: "No ntfy server, where devices leave the message that starts a connection.",
      value: DEFAULT_RTC_NTFY_URL,
    },
    {
      key: "topic-prefix",
      missing: "No topic prefix, the random name of this machine's mailboxes on the ntfy server.",
      value: topicPrefix,
    },
    {
      key: "web-app-url",
      missing:
        hostedWebApp === undefined
          ? "No web app URL: the https address of the F10 Code web app you host, which opens pairing links."
          : "No web app URL, where pairing links open.",
      // The gateway refuses the placeholder, so a pasted line changes nothing by mistake.
      value: hostedWebApp ?? "'<your web app URL>'",
    },
    { key: "remote-enabled", missing: "Remote access is turned off.", value: "true" },
  ].filter(({ key }) => config.get(key) === (key === "remote-enabled" ? "false" : ""));
  return { config, lacking, hostedWebApp };
});

const describeServers = (config: ReadonlyMap<string, string>) => {
  const ntfy = config.get("ntfy-url") || DEFAULT_RTC_NTFY_URL;
  const stun = config.get("stun-url") ?? DEFAULT_RTC_STUN_URL;
  if (ntfy === DEFAULT_RTC_NTFY_URL && stun === DEFAULT_RTC_STUN_URL) {
    return "servers the F10 team runs (ntfy and STUN)";
  }
  return [
    ntfy === DEFAULT_RTC_NTFY_URL ? "the F10 team's ntfy server" : `the ntfy server ${ntfy}`,
    ...(stun === ""
      ? []
      : [stun === DEFAULT_RTC_STUN_URL ? "the F10 team's STUN server" : `the STUN server ${stun}`]),
  ].join(" and ");
};

/** What `config get` says is missing for remote access; none when it is set up. */
const remoteAccessNotSetUp = Effect.fn("GatewayCli.remoteAccessNotSetUp")(function* (
  input: GatewayTarget,
  refusal: GatewayCliError,
) {
  const { config, lacking, hostedWebApp } = yield* readRemoteAccess(input);
  if (lacking.length === 0) return Option.none<RemoteAccessNotSetUpError>();
  const set = yield* setCommand(input);
  return Option.some(
    new RemoteAccessNotSetUpError({
      missing: lacking.map(({ missing }) => missing),
      commands: lacking.map(({ key, value }) => set(key, value)),
      usesHostedServers: ["", DEFAULT_RTC_NTFY_URL].includes(config.get("ntfy-url") ?? ""),
      servers: describeServers(config),
      hostedWebApp: lacking.some(({ key }) => key === "web-app-url") ? hostedWebApp : undefined,
      refusal,
    }),
  );
});

/**
 * Sets what remote access lacks and nothing that has a value. Only a machine with its own ntfy
 * server is asked for a web app: `askWebAppUrl` runs before anything is set, and again (`refused`)
 * while the gateway refuses its answer.
 */
export const turnOnRemoteAccess = Effect.fn("GatewayCli.turnOnRemoteAccess")(function* <R>(
  input: GatewayTarget & {
    readonly askWebAppUrl: (refused: boolean) => Effect.Effect<string, Terminal.QuitError, R>;
  },
) {
  const set = (key: string, value: string) =>
    runGateway(`set ${key}`, {
      gateway: input.gateway,
      args: ["config", "set", key, "--stdin", "--state", input.stateDir],
      timeout: Duration.seconds(30),
      stdin: value,
    });
  const setWebAppUrl = Effect.gen(function* () {
    for (let refused = false; ; refused = true) {
      const answer = (yield* input.askWebAppUrl(refused)).trim();
      // The gateway takes an empty value as "not set".
      if (answer === "") continue;
      const accepted = yield* set("web-app-url", answer).pipe(
        Effect.as(true),
        Effect.catchTags({
          GatewayCliError: (error) =>
            isRefusal(error, "invalid") ? Effect.succeed(false) : Effect.fail(error),
        }),
      );
      if (accepted) return;
    }
  });

  const done: Array<string> = [];
  const { lacking: planned, hostedWebApp } = yield* readRemoteAccess(input);
  yield* Effect.gen(function* () {
    let lacking = planned;
    while (lacking[0] !== undefined) {
      const next = lacking.find(({ key }) => key === "web-app-url") ?? lacking[0];
      yield* next.key === "web-app-url" && hostedWebApp === undefined
        ? setWebAppUrl
        : set(next.key, next.value);
      done.push(next.key);
      // Read again each time: the desktop app may be setting this machine up too.
      lacking = (yield* readRemoteAccess(input)).lacking;
    }
  }).pipe(
    Effect.catchTags({
      GatewayCliError: Effect.fnUntraced(function* (cause) {
        const notSet = yield* readRemoteAccess(input).pipe(
          Effect.map(({ lacking }) => lacking.map(({ key }) => key)),
          Effect.orElseSucceed(() =>
            planned.map(({ key }) => key).filter((key) => !done.includes(key)),
          ),
        );
        return yield* new RemoteAccessPartlySetUpError({
          set: planned.map(({ key }) => key).filter((key) => !notSet.includes(key)),
          notSet,
          cause,
        });
      }),
    }),
  );
  return { set: done, undo: (yield* setCommand(input))("remote-enabled", "false") };
});

/** `f10-gateway pair --json`, which asks the running gateway over its admin socket. */
export const pairThroughGateway = Effect.fn("GatewayCli.pair")(function* (input: {
  readonly gateway: string;
  readonly stateDir: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly label: Option.Option<string>;
}) {
  const created = yield* runJson("create a pairing link", decodePairJson, {
    gateway: input.gateway,
    args: [
      "pair",
      "--json",
      "--state",
      input.stateDir,
      "--scopes",
      input.scopes.join(","),
      // The gateway counts link lifetimes in minutes.
      ...Option.match(input.ttl, {
        onNone: () => [],
        onSome: (ttl) => ["--ttl", `${Math.max(1, Math.ceil(Duration.toMinutes(ttl)))}m`],
      }),
      ...Option.match(input.label, { onNone: () => [], onSome: (label) => ["--label", label] }),
    ],
    timeout: Duration.seconds(30),
  }).pipe(
    Effect.catchTags({
      GatewayCliError: (error) =>
        remoteAccessNotSetUp(input, error).pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.flatMap((setup) => Effect.fail(Option.getOrElse(setup, () => error))),
        ),
    }),
  );
  const url = printable(created.url);
  const text = yield* Effect.fromOption(splitRtcPairingLink(url)).pipe(
    Effect.mapError(
      (cause) =>
        new GatewayCliError({
          action: "create a pairing link",
          reason: "its answer was not understood",
          cause,
        }),
    ),
  );
  return { url, text, expiresAt: created.expiresAt };
});

/** `f10-gateway status --json`: remote access and the fence, as the gateway sees them. */
export const gatewayStatus = Effect.fn("GatewayCli.status")(function* (input: {
  readonly gateway: string;
  readonly stateDir: string;
}) {
  return yield* runJson("report its status", decodeStatusJson, {
    gateway: input.gateway,
    args: ["status", "--json", "--state", input.stateDir],
    timeout: Duration.seconds(5),
  });
});

export const formatGatewayPairOutput = (input: {
  readonly hostLabel: string;
  readonly link: {
    /** With its code: for the QR code only. */
    readonly url: string;
    readonly text: SplitRtcPairingLink;
    readonly expiresAt: DateTime.Utc;
  };
  readonly renderQr: (url: string) => string;
}): string =>
  [
    `Pairing with ${printable(input.hostLabel)} (end-to-end encrypted).`,
    "",
    input.renderQr(input.link.url),
    "",
    "The QR code includes the pairing code, so don't share a picture of it.",
    "",
    `Pairing link: ${input.link.text.link}`,
    `Code: ${input.link.text.code}`,
    `Expires: ${DateTime.formatIso(input.link.expiresAt)}`,
    "",
    "Scan the QR code, or open the link on the other device and type the code there. Don't send the two together: whoever has both can pair.",
    "",
  ].join("\n");

/**
 * The steps that need this install's own commands follow as `gatewayAdvice`. `f10-gateway status`
 * says the same (`warning_text` in cli/admin.rs).
 */
const GATEWAY_WARNINGS: Record<RtcGatewayWarning, string> = {
  state_reset:
    "The gateway's saved state could not be read and was reset. Pair every device again with `f10 pair`.",
  state_unsaved:
    "Recent changes to devices or settings could not be saved, so a restart may undo them. The disk may be full: free up space. The gateway keeps trying.",
  update_failed:
    "The gateway could not be updated, so the last version that worked keeps running. Its log says why. The next update tries again.",
  gateway_behind: "The gateway is older than the server and won't be updated by itself.",
  state_dropped:
    "Some saved devices or pairing links no longer checked out and were removed. The gateway's log names them. Pair those devices again with `f10 pair`.",
  environment_mismatch:
    "The server reports a different environment than the gateway holds. Check the F10 Code install on this computer.",
  node_crash_loop:
    "The server keeps crashing, and devices can't connect while it is down. Its log says why.",
  node_incompatible:
    "The server and the gateway are from different versions, so no device can connect.",
  policy_invalid:
    "The managed policy file could not be read, so remote devices are refused. Check it with `f10 policy check <file>`.",
  fence_linked_dir:
    "~/.config, ~/.config/systemd or another folder that systemd reads units from is a symbolic link, which the server could swap to run programs outside its sandbox. Replace it with a real folder.",
  ntfy_unreachable: "New connections fail: the ntfy server cannot be reached.",
  ntfy_unauthorized:
    "New connections fail: ntfy rejected the token or requires one. Set it in F10 Code under Settings → Sharing & access.",
  ntfy_forbidden:
    "New connections fail: ntfy doesn't allow this computer to read its mailboxes or to write to f10-reply-*. Check the token's permissions on the ntfy server; Test in F10 Code's settings shows which one is missing.",
  ntfy_rate_limited: "New connections are paused until ntfy lifts its rate limit.",
  ntfy_protocol:
    "New connections fail: ntfy answered unexpectedly. Check the address of the ntfy server.",
};

export const formatGatewayStatus = (status: RtcGatewayStatus, label: string) =>
  [
    `  ${label.padEnd(15)}remote access ${status.enabled ? (status.configured ? status.subscription : "unconfigured") : "off"} · fence ${status.fence}`,
    ...status.warnings.map(
      (warning) => `  ${"".padEnd(15)}[${warning}] ${GATEWAY_WARNINGS[warning]}`,
    ),
  ].join("\n");
