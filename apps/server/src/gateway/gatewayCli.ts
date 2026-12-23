// The host CLI asking f10-gateway directly (`pair --json`, `status --json`), never the fenced
// server: what these print comes from the gateway, so Node can't steer pairing or hide the fence
// level. Shapes: `nix/f10-rtc-native/gateway/src/cli/json.rs` and its fixture.
import {
  type AuthEnvironmentScope,
  RtcCreatePairingLinkResult,
  RtcGatewayStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
}

const decodePairJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RtcCreatePairingLinkResult)),
);
const decodeStatusJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RtcGatewayStatus)),
);

const runJson = Effect.fn("GatewayCli.runJson")(function* <A, E>(
  action: string,
  decode: (stdout: string) => Effect.Effect<A, E>,
  input: {
    readonly gateway: string;
    readonly args: ReadonlyArray<string>;
    readonly timeout: Duration.Input;
  },
) {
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
  return yield* decode(result.stdout.trim()).pipe(
    Effect.mapError(
      (cause) => new GatewayCliError({ action, reason: "its answer was not understood", cause }),
    ),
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
  });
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
