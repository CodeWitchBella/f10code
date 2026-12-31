/**
 * The server that `vm:prove:acp` runs: this checkout's, with ACP agents allowed in VM threads. No
 * server that ships can be told to allow them.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../../src/binCli.ts";
import { VmAcpAgents } from "../../src/vm/vmAcpAgents.ts";

if (import.meta.main) {
  HostProcess.Arguments.pipe(
    Effect.flatMap((args) => runCliWith(args.slice(2))),
    Effect.provideService(VmAcpAgents, true),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
