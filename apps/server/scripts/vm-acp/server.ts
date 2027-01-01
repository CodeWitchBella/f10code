/**
 * The server that `vm:prove:acp` runs: this checkout's, with ACP agents allowed in VM threads. No
 * server that ships can be told to allow them, or to run one in a login VM.
 */
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { systemDial } from "@t3tools/vm-firecracker/proxy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../../src/binCli.ts";
import { openCodeRecipe } from "../../src/orchestration-v2/Adapters/AcpVmOpenCode.ts";
import { VmAcpAgents } from "../../src/vm/vmAcpAgents.ts";
import { VmCommandHold } from "../../src/vm/VmBackgroundCommands.ts";
import { type VmLoginRecipe, VmLoginRecipes } from "../../src/vm/VmLoginAgents.ts";
import { VmTunnelScript } from "../../src/vm/vmCodexScript.ts";
import { endWithParents } from "./endWithParents.ts";

/** By provider instance, from the script that starts this server. */
const decodeLogins = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        drive: Schema.String,
        hosts: Schema.Array(Schema.String),
        /** Runs OpenCode by T3 Code's recipe instead of the instance's command. */
        openCode: Schema.optionalKey(
          Schema.Struct({
            /** A script to run in the login VM before each start. */
            before: Schema.String,
            /** Added to the recipe's, or instead of what it sets. */
            env: Schema.Record(Schema.String, Schema.String),
            /** What to start in place of the recipe's command: OpenCode without its protection. */
            command: Schema.optionalKey(Schema.Array(Schema.String)),
          }),
        ),
      }),
    ),
  ),
);
type Login = Effect.Success<ReturnType<typeof decodeLogins>>[string];

/** `acp-agent.mjs` titles its calls so. */
const toolOf: VmLoginRecipe["toolOf"] = ({ title }) => {
  const [, server, tool] = /^(work)_([a-z_]+)$/u.exec(String(title)) ?? [];
  return server === undefined || tool === undefined ? undefined : { server, tool };
};

const recipeOf = ({ drive, hosts, openCode }: Login): VmLoginRecipe => {
  if (openCode === undefined) return { agent: "scripted", drive, hosts, toolOf };
  const command = openCode.command ?? openCodeRecipe.command;
  return {
    ...openCodeRecipe,
    drive,
    hosts,
    command: ["/bin/sh", "-c", `${openCode.before}\nexec "$@"`, "sh", ...command],
    env: { ...openCodeRecipe.env, ...openCode.env },
  };
};

/** Hosts that a script stands in for, and its port on this computer. */
const decodeModels = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ hosts: Schema.Array(Schema.String), port: Schema.Int })),
);

if (import.meta.main) {
  endWithParents();
  Effect.gen(function* () {
    const args = yield* HostProcess.Arguments;
    const {
      VM_PROVE_LOGINS = "{}",
      VM_PROVE_MODELS,
      VM_PROVE_COMMAND_HOLD_SECONDS,
    } = yield* HostProcess.Environment;
    const logins = yield* decodeLogins(VM_PROVE_LOGINS);
    const recipes = Object.entries(logins).map(([id, login]) => [id, recipeOf(login)] as const);
    const models = VM_PROVE_MODELS === undefined ? undefined : yield* decodeModels(VM_PROVE_MODELS);
    yield* runCliWith(args.slice(2)).pipe(
      Effect.provideService(VmLoginRecipes, new Map(recipes)),
      Effect.provideService(
        VmCommandHold,
        VM_PROVE_COMMAND_HOLD_SECONDS === undefined
          ? VmCommandHold.defaultValue()
          : Duration.seconds(Number(VM_PROVE_COMMAND_HOLD_SECONDS)),
      ),
      Effect.provideService(
        VmTunnelScript,
        models &&
          ((target) =>
            models.hosts.includes(target.hostname)
              ? NodeNet.connect(models.port, "127.0.0.1")
              : systemDial(target)),
      ),
    );
  }).pipe(
    Effect.provideService(VmAcpAgents, true),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
