import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { gatewayRequired } from "../gateway/gatewayEntry.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
  /** The service starts f10-gateway; older servers never pass it. */
  underGateway: Flag.Boolean("under-gateway").pipe(Flag.withDefault(false)),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol, underGateway }) =>
    Effect.gen(function* () {
      const result = runServicePreflight({
        databasePath,
        launcherProtocol,
        needsGateway: (yield* gatewayRequired) && !underGateway,
      });
      // oxlint-disable-next-line effecttsgo/global-json-in-effect -- A fixed, schema-shaped record.
      yield* Console.log(JSON.stringify(result));
    }),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
