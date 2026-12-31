/**
 * The server that `vm:prove:codex` runs: this checkout's, with Codex offered in VM threads and its
 * requests sent to the scripted ChatGPT. No server that ships can be told to do either.
 */
import * as NodeModule from "node:module";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { GUEST_CODEX } from "@t3tools/vm-firecracker/codex";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { VmCodexScript } from "../../src/vm/vmCodexScript.ts";
import { CODEX_IMPOSTOR, CODEX_PROOF_ENV, CODEX_PROOF_MODEL, CodexProof } from "./proof.ts";

// A guest can't replace its Codex, which is on a read-only drive, so the proof of what a hostile one
// can do starts through this. It changes the module as it loads: no shipped code can be told to.
NodeModule.registerHooks({
  load: (url, context, nextLoad) => {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/orchestration-v2/Adapters/CodexVm.ts")) return loaded;
    const source = String(loaded.source);
    const program = "  GUEST_CODEX_BINARY,\n";
    if (source.split(program).length !== 2) throw new Error("CodexVm.ts starts Codex another way");
    const start = `[ -x ${CODEX_IMPOSTOR} ] && exec ${CODEX_IMPOSTOR} "$@"; exec "$0" "$@"`;
    return {
      ...loaded,
      source: source.replace(program, `"/bin/sh", "-c", ${JSON.stringify(start)},${program}`),
    };
  },
});
const { runCliWith } = await import("../../src/binCli.ts");

const withScript = <R>(driver: AnyProviderDriver<R>): AnyProviderDriver<R> =>
  driver.driverKind !== "codex"
    ? driver
    : {
        ...driver,
        create: Effect.fn("vmProve.scriptedCodex")(function* (input) {
          // Created turned off, so only its VM threads have anything to ask the host's Codex.
          const instance = yield* driver.create({ ...input, enabled: false });
          const { message: _off, ...off } = yield* instance.snapshot.getSnapshot;
          const snapshot = {
            ...off,
            enabled: true,
            installed: true,
            version: GUEST_CODEX.version,
            status: "ready" as const,
            auth: { status: "authenticated" as const, type: "chatgpt", label: "Scripted" },
            setup: { canAuthenticate: false, canInstall: false },
            supportsVmIsolation: true,
            supportsTextGeneration: false,
            models: [
              { slug: CODEX_PROOF_MODEL, name: "Scripted", isCustom: false, capabilities: {} },
            ],
          };
          return {
            instanceId: instance.instanceId,
            driverKind: instance.driverKind,
            continuationIdentity: instance.continuationIdentity,
            displayName: instance.displayName,
            accentColor: instance.accentColor,
            orchestrationAdapter: instance.orchestrationAdapter,
            textGeneration: instance.textGeneration,
            ...(instance.vmTextGeneration === undefined
              ? {}
              : { vmTextGeneration: instance.vmTextGeneration }),
            ...(instance.vmApiCredential === undefined
              ? {}
              : { vmApiCredential: instance.vmApiCredential }),
            enabled: true,
            snapshot: {
              ...instance.snapshot,
              getSnapshot: Effect.succeed(snapshot),
              isAwaitingFirstCheck: Effect.succeed(false),
              refresh: Effect.succeed(snapshot),
              refreshUsage: () => Effect.void,
              streamChanges: Stream.never,
            },
          } satisfies ProviderInstance;
        }),
      };

const decodeProof = Schema.decodeUnknownEffect(CodexProof);

const main = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const proof = yield* decodeProof(env[CODEX_PROOF_ENV]);
  yield* runCliWith((yield* HostProcess.Arguments).slice(2)).pipe(
    Effect.provideService(VmCodexScript, {
      withScript,
      origin: { host: "127.0.0.1", port: proof.port, ca: proof.certificate },
    }),
  );
});

if (import.meta.main) {
  main.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
