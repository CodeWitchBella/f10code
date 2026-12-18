import {
  exportRtcKeys,
  generateRtcKeys,
  importRtcKeys,
  RtcPrivateKeyJwks,
  type WebRtcKeys,
} from "@t3tools/shared/rtc/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** Unrelated to any other key this server holds; losing it means every RTC device re-pairs. */
const SECRET_NAME = "rtc-environment-p384-keys";

const KeysJson = Schema.fromJsonString(RtcPrivateKeyJwks);
const decodeKeysJson = Schema.decodeEffect(KeysJson);
const encodeKeysJson = Schema.encodeEffect(KeysJson);

export class RtcEnvironmentKeysError extends Schema.TaggedError<RtcEnvironmentKeysError>()(
  "RtcEnvironmentKeysError",
  {
    operation: Schema.Literals(["load", "generate", "store"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `RTC environment keys could not ${this.operation}`;
  }
}

/** The environment's signing and KEM key pairs, with non-extractable private keys once loaded. */
export class RtcEnvironmentKeys extends Context.Service<
  RtcEnvironmentKeys,
  {
    /** Generates and stores the keys on first use (turning RTC on), then loads them. */
    readonly get: Effect.Effect<WebRtcKeys, RtcEnvironmentKeysError>;
    /** Stored keys only: a CLI must not generate keys behind the running server's back. */
    readonly load: Effect.Effect<Option.Option<WebRtcKeys>, RtcEnvironmentKeysError>;
  }
>()("t3/rtc/RtcEnvironmentKeys") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);
  let cached: WebRtcKeys | undefined;

  const loadStored = Effect.gen(function* () {
    const stored = yield* secrets.get(SECRET_NAME);
    if (Option.isNone(stored)) return Option.none<WebRtcKeys>();
    const jwks = yield* decodeKeysJson(new TextDecoder().decode(stored.value));
    return Option.some(yield* importRtcKeys(jwks));
  }).pipe(Effect.mapError((cause) => new RtcEnvironmentKeysError({ operation: "load", cause })));

  const generate = Effect.gen(function* () {
    const generated = yield* generateRtcKeys({ extractable: true }).pipe(
      Effect.flatMap(exportRtcKeys),
      Effect.flatMap(encodeKeysJson),
      Effect.mapError((cause) => new RtcEnvironmentKeysError({ operation: "generate", cause })),
    );
    const created = yield* secrets.create(SECRET_NAME, new TextEncoder().encode(generated)).pipe(
      Effect.as(true),
      Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () => Effect.succeed(false)),
      Effect.mapError((cause) => new RtcEnvironmentKeysError({ operation: "store", cause })),
    );
    // Another process (a CLI) stored keys first: theirs win, so every link names the same keys.
    if (!created) yield* Effect.logInfo("RTC environment keys already existed");
    const stored = yield* loadStored;
    if (Option.isNone(stored)) {
      return yield* new RtcEnvironmentKeysError({
        operation: "store",
        cause: "missing after store",
      });
    }
    return stored.value;
  });

  const load = Effect.suspend(() =>
    cached === undefined
      ? Effect.tap(loadStored, (keys) =>
          Effect.sync(() => {
            if (Option.isSome(keys)) cached = keys.value;
          }),
        )
      : Effect.succeedSome(cached),
  ).pipe(Effect.withSpan("RtcEnvironmentKeys.load"));

  const get = lock
    .withPermits(1)(
      Effect.suspend(() =>
        cached === undefined
          ? Effect.flatMap(loadStored, (stored) =>
              Option.match(stored, { onNone: () => generate, onSome: Effect.succeed }),
            ).pipe(Effect.tap((keys) => Effect.sync(() => (cached = keys))))
          : Effect.succeed(cached),
      ),
    )
    .pipe(Effect.withSpan("RtcEnvironmentKeys.get"));

  return RtcEnvironmentKeys.of({ get, load });
});

export const layer = Layer.effect(RtcEnvironmentKeys, make);
