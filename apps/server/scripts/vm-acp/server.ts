/**
 * The server that `vm:prove:acp` runs: this checkout's, with ACP agents allowed in VM threads. No
 * server that ships can be told to allow them, or to run one in a login VM.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../../src/binCli.ts";
import { VmAcpAgents } from "../../src/vm/vmAcpAgents.ts";
import { type VmLoginRecipe, VmLoginRecipes } from "../../src/vm/VmLoginAgents.ts";

/** By provider instance, from the script that starts this server. */
const decodeLogins = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({ drive: Schema.String, hosts: Schema.Array(Schema.String) }),
    ),
  ),
);

/** `acp-agent.mjs` titles its calls so. */
const toolOf: VmLoginRecipe["toolOf"] = ({ title }) => {
  const [, server, tool] = /^(work)_([a-z_]+)$/u.exec(String(title)) ?? [];
  return server === undefined || tool === undefined ? undefined : { server, tool };
};

if (import.meta.main) {
  Effect.gen(function* () {
    const args = yield* HostProcess.Arguments;
    const { VM_PROVE_LOGINS = "{}" } = yield* HostProcess.Environment;
    const logins = yield* decodeLogins(VM_PROVE_LOGINS);
    const recipes = Object.entries(logins).map(
      ([id, login]) => [id, { ...login, toolOf, endsOnOtherTools: true }] as const,
    );
    yield* runCliWith(args.slice(2)).pipe(Effect.provideService(VmLoginRecipes, new Map(recipes)));
  }).pipe(
    Effect.provideService(VmAcpAgents, true),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
