// The gateway's last STATUS frame, kept beside the runtime state for `f10 status` on the host.
// Clients read status over `f10-auth`; this is Node's diagnostic copy only.
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isProcessAlive } from "../serverRuntimeState.ts";
import { type GatewayStatus, GatewayStatusSchema } from "./linkFrames.ts";

const GatewayStatusRecord = Schema.Struct({ pid: Schema.Int, status: GatewayStatusSchema });
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayStatusRecord));

const gatewayStatusPath = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "gateway-status.json");

export const persistGatewayStatus = Effect.fn("GatewayStatus.persist")(function* (
  stateDir: string,
  status: GatewayStatus,
) {
  const path = yield* Path.Path;
  yield* writeFileStringAtomically({
    filePath: gatewayStatusPath(path, stateDir),
    // oxlint-disable-next-line effecttsgo/global-json-in-effect -- A fixed, schema-shaped record.
    contents: `${JSON.stringify({ pid: process.pid, status })}\n`,
  });
});

/** The status the server `pid` last got, while that server runs. */
export const readGatewayStatus = Effect.fn("GatewayStatus.read")(function* (
  stateDir: string,
  pid: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const record = yield* fs
    .readFileString(gatewayStatusPath(path, stateDir))
    .pipe(Effect.flatMap(decodeRecord), Effect.option);
  return Option.filter(record, (r) => r.pid === pid && isProcessAlive(pid)).pipe(
    Option.map((r) => r.status),
  );
});
