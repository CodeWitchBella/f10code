/**
 * The server that `vm:prove:codex` runs: this checkout's, with Codex offered in VM threads and its
 * requests sent to the scripted ChatGPT. No server that ships can be told to do either.
 */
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

import { runCliWith } from "../../src/binCli.ts";
import { VmCodexScript } from "../../src/vm/vmCodexScript.ts";
import { CODEX_PROOF_ENV, CODEX_PROOF_MODEL, CodexProof } from "./proof.ts";

const withScript =
  (proof: typeof CodexProof.Type) =>
  <R>(driver: AnyProviderDriver<R>): AnyProviderDriver<R> =>
    driver.driverKind !== "codex"
      ? driver
      : {
          ...driver,
          create: Effect.fn("vmProve.scriptedCodex")(function* (input) {
            // Created turned off, so nothing probes the host for a Codex.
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
              vmApiCredential: () =>
                Effect.succeed({
                  type: "chatgpt",
                  accessToken: proof.accessToken,
                  accountId: proof.accountId,
                }),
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
      withScript: withScript(proof),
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
