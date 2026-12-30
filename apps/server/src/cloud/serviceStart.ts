import type { RtcGatewayWarning } from "@t3tools/contracts/rtcAuth";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { gatewayStatus, printable } from "../gateway/gatewayCli.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";

export type GatewayServiceState =
  | { readonly state: "started" | "starting" | "stopped" }
  /** `reason`: what the gateway said last, or why its server doesn't run; none when neither is known. */
  | {
      readonly state: "failed";
      readonly reason: string | undefined;
      /** Something killed it and systemd is about to start it again, so it may still come up. */
      readonly killed?: boolean;
    };

const START_LIMIT = Duration.seconds(20);
const POLL_INTERVAL = Duration.millis(250);
const GATEWAY_LOG_PREFIX = "f10-gateway: ";
/** A paste-ready refusal runs to a few hundred characters; anything far longer isn't one. */
const MAX_REASON = 2_000;

const SERVER_FAILURES: Partial<Record<RtcGatewayWarning, string>> = {
  node_crash_loop: "f10-gateway runs, but the server keeps stopping soon after it starts.",
  node_incompatible:
    "f10-gateway runs, but it is from another version than the server, so no device can connect.",
};

export interface GatewayServiceInput {
  readonly unit: string;
  readonly gateway: string;
  readonly stateDir: string;
  readonly runtimeStatePath: string;
}

/** Whether the unit runs a server. systemd calls a `Type=simple` unit active once it has execed. */
export const readGatewayService = Effect.fn("cloud.service_start.read")(function* (
  input: GatewayServiceInput,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: Duration.seconds(5) }).pipe(
      Effect.map((result) => (result.code === 0 ? result.stdout : "")),
      Effect.orElseSucceed(() => ""),
    );
  const shown = yield* run("systemctl", [
    "--user",
    "show",
    input.unit,
    "--property=ActiveState,SubState,Result,InvocationID",
  ]);
  const properties = new Map(
    shown.split("\n").map((line) => [line.split("=", 1)[0], line.replace(/^[^=]*=/u, "")]),
  );
  const active = properties.get("ActiveState");
  const restarting = properties.get("SubState")?.startsWith("auto-restart") === true;
  if (restarting && properties.get("Result") === "signal") {
    return {
      state: "failed",
      reason: "Something killed f10-gateway. systemd starts it again in a few seconds.",
      killed: true,
    } satisfies GatewayServiceState;
  }
  if (active === "failed" || restarting) {
    // Only this run's lines: the server's output goes to the same journal, so an earlier run could
    // hold a line it wrote in the gateway's name. A gateway that refuses to start ran no server.
    const invocation = properties.get("InvocationID") ?? "";
    const journal = /^[0-9a-f]{32}$/u.test(invocation)
      ? yield* run("journalctl", [
          "--user",
          `_SYSTEMD_INVOCATION_ID=${invocation}`,
          "--output=cat",
          "--no-pager",
          "--lines=50",
        ])
      : "";
    const last = journal.split("\n").findLast((line) => line.startsWith(GATEWAY_LOG_PREFIX));
    return {
      state: "failed",
      reason: last && printable(last.slice(GATEWAY_LOG_PREFIX.length)).slice(0, MAX_REASON),
    } satisfies GatewayServiceState;
  }
  if (active === "inactive") return { state: "stopped" } satisfies GatewayServiceState;
  const status = yield* gatewayStatus(input).pipe(Effect.option);
  if (Option.isNone(status)) return { state: "starting" } satisfies GatewayServiceState;
  const reason = status.value.warnings.map((warning) => SERVER_FAILURES[warning]).find(Boolean);
  if (reason !== undefined) return { state: "failed", reason } satisfies GatewayServiceState;
  const server = yield* readLiveServerRuntimeState(input.runtimeStatePath);
  return { state: Option.isSome(server) ? "started" : "starting" } satisfies GatewayServiceState;
});

/**
 * Waits until the service just started runs a server or fails; `starting` if it is still at it. A
 * killed gateway (an update can be hit by it halfway) only counts as failed if no server follows.
 */
export const awaitGatewayService = Effect.fn("cloud.service_start.await")(function* (
  input: GatewayServiceInput,
) {
  let killed: GatewayServiceState | undefined;
  return yield* readGatewayService(input).pipe(
    Effect.map((service): GatewayServiceState => {
      killed = service.state === "failed" && service.killed === true ? service : undefined;
      if (killed === undefined) return service;
      return { state: "starting" };
    }),
    Effect.tap(({ state }) => (state === "starting" ? Effect.sleep(POLL_INTERVAL) : Effect.void)),
    Effect.repeat({ while: ({ state }) => state === "starting" }),
    Effect.timeoutOrElse({
      duration: START_LIMIT,
      orElse: () => Effect.sync((): GatewayServiceState => killed ?? { state: "starting" }),
    }),
  );
});
