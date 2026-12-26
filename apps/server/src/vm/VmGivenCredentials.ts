/**
 * Credentials the user gave to one VM, by answering its agent's request for one. They are kept
 * apart from the VM's record on purpose: whatever copies a thread's access can't take them along,
 * and no event, projection or client ever holds a value. They go with the VM.
 */
import type { VmId, VmNetworkCredential } from "@t3tools/contracts";
import { VmNetworkCredentialScheme } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export interface VmGivenCredential {
  /** One exact host name, normalized. */
  readonly host: string;
  readonly credential: VmNetworkCredential;
}

export class VmGivenCredentialsError extends Schema.TaggedError<VmGivenCredentialsError>()(
  "VmGivenCredentialsError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not ${this.operation} the credentials given to a VM.`;
  }
}

const Stored = Schema.fromJsonString(
  Schema.Struct({
    vmId: Schema.String,
    credentials: Schema.Array(
      Schema.Struct({
        host: Schema.String,
        scheme: VmNetworkCredentialScheme,
        name: Schema.optionalKey(Schema.String),
        value: Schema.String,
      }),
    ),
  }),
);
const encodeStored = Schema.encodeEffect(Stored);
const decodeStored = Schema.decodeUnknownOption(Stored);

export class VmGivenCredentials extends Context.Reference<{
  readonly list: (
    vmId: VmId,
  ) => Effect.Effect<ReadonlyArray<VmGivenCredential>, VmGivenCredentialsError>;
  /** False, and nothing changed, when the VM already has one for that host. */
  readonly give: (
    vmId: VmId,
    given: VmGivenCredential,
  ) => Effect.Effect<boolean, VmGivenCredentialsError>;
  readonly remove: (
    vmId: VmId,
    hosts: ReadonlyArray<string>,
  ) => Effect.Effect<void, VmGivenCredentialsError>;
  /** All of them, before the VM itself goes. */
  readonly forget: (vmId: VmId) => Effect.Effect<void, VmGivenCredentialsError>;
  readonly changes: Stream.Stream<void>;
}>("t3/vm/VmGivenCredentials", {
  // A VM has none, and none can be given to it.
  defaultValue: () => ({
    list: () => Effect.succeed([]),
    give: () => Effect.fail(new VmGivenCredentialsError({ operation: "write" })),
    remove: () => Effect.void,
    forget: () => Effect.void,
    changes: Stream.empty,
  }),
}) {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const changes = yield* PubSub.sliding<void>(1);
  // Every proxied request asks, so what was read once stays; this server alone writes them.
  const known = new Map<VmId, ReadonlyArray<VmGivenCredential>>();
  const lock = yield* Semaphore.make(1);

  // Hashed: a delegated task's id is too long for a file name.
  const nameOf = (vmId: VmId) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(vmId)).pipe(
      Effect.orDie,
      Effect.map((hash) => `vm-given-${hash}`),
    );

  const read = Effect.fn("VmGivenCredentials.read")(function* (vmId: VmId) {
    const cached = known.get(vmId);
    if (cached !== undefined) return cached;
    const stored = yield* store
      .get(yield* nameOf(vmId))
      .pipe(Effect.mapError((cause) => new VmGivenCredentialsError({ operation: "read", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    // Without its cause, which would quote the values.
    if (Option.isSome(stored) && Option.isNone(decoded)) {
      yield* Effect.logWarning("The credentials given to a VM can't be read; it has none.", {
        vmId,
      });
    }
    const given = Option.match(decoded, {
      onNone: () => [],
      onSome: ({ credentials }) =>
        credentials.map(({ host, ...credential }) => ({ host, credential })),
    });
    known.set(vmId, given);
    return given;
  });

  const write = Effect.fn("VmGivenCredentials.write")(
    function* (vmId: VmId, next: ReadonlyArray<VmGivenCredential>) {
      const name = yield* nameOf(vmId);
      if (next.length === 0) yield* store.remove(name);
      else {
        const text = yield* encodeStored({
          vmId,
          credentials: next.map(({ host, credential: { scheme, name, value } }) => ({
            host,
            scheme,
            ...(name === undefined ? {} : { name }),
            value,
          })),
        }).pipe(Effect.orDie);
        yield* store.set(name, new TextEncoder().encode(text));
      }
      known.set(vmId, next);
      yield* PubSub.publish(changes, undefined);
    },
    Effect.mapError((cause) => new VmGivenCredentialsError({ operation: "write", cause })),
    Effect.uninterruptible,
  );

  const list = (vmId: VmId) =>
    Effect.suspend(() => {
      const cached = known.get(vmId);
      return cached === undefined ? lock.withPermits(1)(read(vmId)) : Effect.succeed(cached);
    });

  return {
    list,
    give: Effect.fn("VmGivenCredentials.give")(function* (vmId, given) {
      const current = yield* read(vmId);
      if (current.some(({ host }) => host === given.host)) return false;
      yield* write(vmId, [...current, given]);
      return true;
    }, lock.withPermits(1)),
    remove: Effect.fn("VmGivenCredentials.remove")(function* (vmId, hosts) {
      const current = yield* read(vmId);
      const next = current.filter(({ host }) => !hosts.includes(host));
      if (next.length < current.length) yield* write(vmId, next);
    }, lock.withPermits(1)),
    forget: Effect.fn("VmGivenCredentials.forget")(function* (vmId) {
      yield* write(vmId, []);
      known.delete(vmId);
    }, lock.withPermits(1)),
    changes: Stream.fromPubSub(changes),
  } satisfies Context.Service.Shape<typeof VmGivenCredentials>;
});

export const layer = Layer.effect(VmGivenCredentials, make);
