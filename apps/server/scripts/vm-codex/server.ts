/**
 * The server that `vm:prove:codex` runs: this checkout's, with its requests to OpenAI and its VMs'
 * sent to the scripted one. No server that ships can be told to do that.
 */
import * as NodeModule from "node:module";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { VmCodexScript } from "../../src/vm/vmCodexScript.ts";
import { CODEX_IMPOSTOR, CODEX_PROOF_ENV, CodexProof, SCRIPTED_HOSTS } from "./proof.ts";

// A guest can't replace its Codex, which is on a read-only drive, so the proof of what a hostile one
// can do starts through this. It changes the module as it loads: no shipped code can be told to.
NodeModule.registerHooks({
  load: (url, context, nextLoad) => {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/orchestration-v2/Adapters/CodexVm.ts")) return loaded;
    const source = String(loaded.source);
    const program = "  GUEST_CODEX_BINARY,\n";
    if (source.split(program).length !== 2) throw new Error("CodexVm.ts starts Codex another way");
    // Holds Codex's stderr, so that the word of its end always comes late, as from a busy machine.
    const late = "{ while kill -0 $$; do sleep 1; done; sleep 5; } 2>/dev/null &";
    const start = `${late} [ -x ${CODEX_IMPOSTOR} ] && exec ${CODEX_IMPOSTOR} "$@"; exec "$0" "$@"`;
    return {
      ...loaded,
      source: source.replace(program, `"/bin/sh", "-c", ${JSON.stringify(start)},${program}`),
    };
  },
});
const { runCliWith } = await import("../../src/binCli.ts");

/** What the server itself asks OpenAI, sent to the script. Codex finds it through its proxy. */
// oxlint-disable effecttsgo/global-fetch -- It is what the server's HttpClient calls.
const scriptedFetch =
  (port: number): typeof globalThis.fetch =>
  (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!SCRIPTED_HOSTS.includes(url.host)) return globalThis.fetch(input, init);
    const scripted = new URL(url.pathname + url.search, `http://127.0.0.1:${port}`);
    return globalThis.fetch(
      input instanceof Request ? new Request(scripted, input) : scripted,
      init,
    );
  };

// oxlint-enable effecttsgo/global-fetch
const decodeProof = Schema.decodeUnknownEffect(CodexProof);

const main = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const proof = yield* decodeProof(env[CODEX_PROOF_ENV]);
  yield* runCliWith((yield* HostProcess.Arguments).slice(2)).pipe(
    Effect.provideService(VmCodexScript, {
      origin: { host: "127.0.0.1", port: proof.port, ca: proof.certificate },
    }),
    Effect.provideService(FetchHttpClient.Fetch, scriptedFetch(proof.proxyPort)),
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
