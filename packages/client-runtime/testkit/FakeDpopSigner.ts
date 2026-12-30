import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedRelay from "../src/relay/managedRelay.ts";

export interface RecordedDpopProof {
  readonly method: string;
  readonly url: string;
  readonly accessToken: string | undefined;
  readonly proof: string;
}

export interface FakeDpopSigner {
  readonly thumbprint: string;
  readonly proofs: Array<RecordedDpopProof>;
  readonly layer: Layer.Layer<ManagedRelay.ManagedRelayDpopSigner>;
}

export const makeFakeDpopSigner = (thumbprint = "thumbprint-1"): FakeDpopSigner => {
  const proofs: Array<RecordedDpopProof> = [];
  let counter = 0;
  const service = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed(thumbprint),
    createProof: (input) =>
      Effect.sync(() => {
        const proof = `dpop-proof-${++counter}:${input.method}:${new URL(input.url).pathname}`;
        proofs.push({
          method: input.method,
          url: input.url,
          accessToken: input.accessToken,
          proof,
        });
        return proof;
      }),
  });
  return {
    thumbprint,
    proofs,
    layer: Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, service),
  };
};
