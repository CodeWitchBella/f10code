import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopFlatpak from "../app/DesktopFlatpak.ts";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

/** Data saved without the Secret portal that a Flatpak can't decrypt: read it as absent. */
export class ElectronSafeStorageUnreadableError extends Schema.TaggedError<ElectronSafeStorageUnreadableError>()(
  "ElectronSafeStorageUnreadableError",
  {
    format: Schema.String,
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return `Electron safe storage can't read ${this.format} data in the Flatpak.`;
  }
}

/** The Secret portal can't decrypt now (keyring locked or not started): retry, don't reset. */
export class ElectronSafeStorageUnavailableError extends Schema.TaggedError<ElectronSafeStorageUnavailableError>()(
  "ElectronSafeStorageUnavailableError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "The Secret portal is unavailable, so saved secrets can't be read until it is.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
  ElectronSafeStorageUnreadableError,
  ElectronSafeStorageUnavailableError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<
      string,
      | ElectronSafeStorageDecryptError
      | ElectronSafeStorageUnreadableError
      | ElectronSafeStorageUnavailableError
    >;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

// Chromium's version prefix: v10 is its hard-coded key, v11 the Secret Service's, v12 the portal's.
const ciphertextFormat = (value: Uint8Array) => {
  const prefix = Buffer.from(value.subarray(0, 3)).toString("latin1");
  return /^v\d\d$/.test(prefix) ? prefix : "unknown";
};

type SafeStorageApi = Pick<
  Electron.SafeStorage,
  | "isEncryptionAvailable"
  | "encryptString"
  | "decryptString"
  | "encryptStringAsync"
  | "decryptStringAsync"
  | "getSelectedStorageBackend"
>;

/** @public */
export const make = Effect.fn("ElectronSafeStorage.make")(function* (
  safeStorage: SafeStorageApi = Electron.safeStorage,
) {
  const platform = yield* HostProcess.Platform;
  // The sandbox can only reach the Secret portal, and `isAsyncEncryptionAvailable()` is true
  // even when the async API falls back to v10, so only the ciphertext itself is trusted.
  const flatpak = yield* DesktopFlatpak.isSandboxed;
  const encryptError = (cause: unknown) => new ElectronSafeStorageEncryptError({ cause });
  const decryptError = (cause: unknown) => new ElectronSafeStorageDecryptError({ cause });
  // Linux reads its key asynchronously, which is how a Flatpak reaches the Secret portal.
  // Chromium has no async KWallet key provider, so KWallet keeps the sync API. Read after
  // ready, when Electron knows the backend.
  const useAsync = () =>
    platform === "linux" &&
    (flatpak || !safeStorage.getSelectedStorageBackend().startsWith("kwallet"));
  const encrypt = (value: string) =>
    useAsync()
      ? Effect.tryPromise({
          try: () => safeStorage.encryptStringAsync(value),
          catch: encryptError,
        })
      : Effect.try({ try: () => safeStorage.encryptString(value), catch: encryptError });
  const decrypt = (value: Uint8Array) =>
    useAsync()
      ? Effect.tryPromise({
          try: () => safeStorage.decryptStringAsync(Buffer.from(value)),
          catch: decryptError,
        }).pipe(Effect.map(({ result }) => result))
      : Effect.try({
          try: () => safeStorage.decryptString(Buffer.from(value)),
          catch: decryptError,
        });
  // v10 is Chromium's hard-coded key: never written on Linux, where it would replace a real key.
  const accepts = (format: string) =>
    flatpak ? format === "v12" : platform !== "linux" || format !== "v10";

  return ElectronSafeStorage.of({
    isEncryptionAvailable: flatpak
      ? Effect.succeed(true)
      : Effect.try({
          try: () => safeStorage.isEncryptionAvailable(),
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function* (value) {
      const encrypted = yield* encrypt(value);
      const format = ciphertextFormat(encrypted);
      if (!accepts(format)) {
        return yield* encryptError(
          new Error(
            flatpak
              ? `The Secret portal did not encrypt the secret (got ${format}, not v12).`
              : `The keyring did not encrypt the secret (got ${format}).`,
          ),
        );
      }
      return encrypted;
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function* (value) {
      const format = ciphertextFormat(value);
      // v10 is Chromium's public hard-coded key, so a planted v10 blob decrypts without the
      // portal; refuse it before decrypting, not only on a decrypt error. v11/v12 can't be forged.
      if (flatpak && format === "v10") {
        return yield* new ElectronSafeStorageUnreadableError({
          format,
          cause: new Error("Refusing a v10 ciphertext in the Flatpak (Chromium's hard-coded key)."),
        });
      }
      return yield* decrypt(value).pipe(
        Effect.catchIf(
          () => flatpak,
          Effect.fnUntraced(function* (error) {
            if (format !== "v12") {
              return yield* new ElectronSafeStorageUnreadableError({ format, cause: error });
            }
            // A portal that encrypts now but can't read this lost its key; one that can't
            // encrypt is unavailable for now, and resetting would drop data it may still read.
            const probe = yield* encrypt("").pipe(Effect.option);
            if (probe._tag === "Some" && ciphertextFormat(probe.value) === "v12") {
              return yield* error;
            }
            return yield* new ElectronSafeStorageUnavailableError({ cause: error });
          }),
        ),
      );
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make());
