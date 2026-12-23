// The host CLI asking f10-gateway directly (`pair --json`, `status --json`), never the fenced
// server: what these print comes from the gateway, so Node can't steer pairing or hide the fence
// level. Shapes: `nix/f10-rtc-native/gateway/src/cli/json.rs` and its fixture.
import {
  type AuthEnvironmentScope,
  DEFAULT_RTC_NTFY_URL,
  RtcCreatePairingLinkResult,
  RtcGatewayStatus,
} from "@t3tools/contracts";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SecureRandom from "effect/crypto/SecureRandom";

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

/** Remote access isn't set up, so there is nothing a pairing link could lead to. */
export class RemoteAccessNotSetUpError extends Schema.TaggedError<RemoteAccessNotSetUpError>()(
  "RemoteAccessNotSetUpError",
  {
    missing: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.String),
    usesHostedServers: Schema.Boolean,
  },
) {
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
}

const runGateway = Effect.fn("GatewayCli.run")(function* (action: string, input: GatewayCommand) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({ command: input.gateway, args: input.args, timeout: input.timeout })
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

/** What `config get` says is missing for remote access; none when it is set up. */
const remoteAccessNotSetUp = Effect.fn("GatewayCli.remoteAccessNotSetUp")(function* (input: {
  readonly gateway: string;
  readonly stateDir: string;
}) {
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
  const stateDir =
    input.stateDir === (yield* defaultGatewayStateDir)
      ? ""
      : ` --state ${hostShellWord("linux", input.stateDir)}`;
  const set = (key: string, value: string) =>
    `${hostShellWord("linux", input.gateway)} config set ${key} ${value}${stateDir}`;
  // Hex: a value that starts with `-` would read as an option.
  const topicPrefix = Buffer.from(
    yield* (yield* SecureRandom.SecureRandom).randomBytes(REMOTE_TOPIC_PREFIX_BYTES),
  ).toString("hex");
  const settings = [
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
        "No web app URL: the https address of the F10 Code web app you host, which opens pairing links.",
      // The gateway refuses it as it stands, so a pasted line changes nothing by mistake.
      value: "'<your web app URL>'",
    },
  ].filter(({ key }) => config.get(key) === "");
  const off = config.get("remote-enabled") === "false";
  if (settings.length === 0 && !off) return Option.none<RemoteAccessNotSetUpError>();
  return Option.some(
    new RemoteAccessNotSetUpError({
      missing: [
        ...settings.map(({ missing }) => missing),
        ...(off ? ["Remote access is turned off."] : []),
      ],
      commands: [
        ...settings.map(({ key, value }) => set(key, value)),
        ...(off ? [set("remote-enabled", "true")] : []),
      ],
      usesHostedServers: ["", DEFAULT_RTC_NTFY_URL].includes(config.get("ntfy-url") ?? ""),
    }),
  );
});

/** `f10-gateway pair --json`, which asks the running gateway over its admin socket. */
export const pairThroughGateway = Effect.fn("GatewayCli.pair")(function* (input: {
  readonly gateway: string;
  readonly stateDir: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly label: Option.Option<string>;
}) {
  return yield* runJson("create a pairing link", decodePairJson, {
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
        remoteAccessNotSetUp(input).pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.flatMap((setup) => Effect.fail(Option.getOrElse(setup, () => error))),
        ),
    }),
  );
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
  readonly link: RtcCreatePairingLinkResult;
  readonly renderQr: (url: string) => string;
}): string => {
  const url = printable(input.link.url);
  return [
    `Pairing with ${printable(input.hostLabel)} (end-to-end encrypted).`,
    "",
    input.renderQr(url),
    "",
    `Pairing link: ${url}`,
    `Expires: ${DateTime.formatIso(input.link.expiresAt)}`,
    "",
  ].join("\n");
};

export const formatGatewayStatus = (status: RtcGatewayStatus, label: string) =>
  [
    `  ${label.padEnd(15)}remote access ${status.enabled ? (status.configured ? status.subscription : "unconfigured") : "off"} · fence ${status.fence}`,
    ...status.warnings.map(
      (warning) =>
        `  ${"".padEnd(15)}warning: ${warning}${warning === "state_unsaved" ? " (recent changes could not be saved, so a restart may undo them)" : ""}`,
    ),
  ].join("\n");
