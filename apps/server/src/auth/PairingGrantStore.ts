import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  type AuthPairingLink,
  mcpApprovalCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  parseMcpApprovalCode,
  type ServerAuthBootstrapMethod,
} from "@t3tools/contracts";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  isValidDesktopBootstrapToken,
} from "@t3tools/shared/desktopBootstrapToken";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";

export interface BootstrapGrant {
  readonly method: ServerAuthBootstrapMethod;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly label?: string;
  readonly proofKeyThumbprint?: string;
  readonly expiresAt: DateTime.DateTime;
}

export class UnknownBootstrapCredentialError extends Schema.TaggedError<UnknownBootstrapCredentialError>()(
  "UnknownBootstrapCredentialError",
  {},
) {
  override get message(): string {
    return "Unknown bootstrap credential.";
  }
}

export class ExpiredBootstrapCredentialError extends Schema.TaggedError<ExpiredBootstrapCredentialError>()(
  "ExpiredBootstrapCredentialError",
  {},
) {
  override get message(): string {
    return "Bootstrap credential expired.";
  }
}

export class BootstrapCredentialProofKeyMismatchError extends Schema.TaggedError<BootstrapCredentialProofKeyMismatchError>()(
  "BootstrapCredentialProofKeyMismatchError",
  {},
) {
  override get message(): string {
    return "Bootstrap credential proof key mismatch.";
  }
}

export class UnavailableBootstrapCredentialError extends Schema.TaggedError<UnavailableBootstrapCredentialError>()(
  "UnavailableBootstrapCredentialError",
  {},
) {
  override get message(): string {
    return "Bootstrap credential is no longer available.";
  }
}

export class BootstrapCredentialScopeNotGrantedError extends Schema.TaggedError<BootstrapCredentialScopeNotGrantedError>()(
  "BootstrapCredentialScopeNotGrantedError",
  {},
) {
  override get message(): string {
    return "The requested authentication scope was not granted.";
  }
}

export class BootstrapCredentialNotRtcPairableError extends Schema.TaggedError<BootstrapCredentialNotRtcPairableError>()(
  "BootstrapCredentialNotRtcPairableError",
  {},
) {
  override get message(): string {
    return "Only a plain pairing link can pair a device over RTC.";
  }
}

export const BootstrapCredentialInvalidError = Schema.Union([
  UnknownBootstrapCredentialError,
  ExpiredBootstrapCredentialError,
  BootstrapCredentialProofKeyMismatchError,
  UnavailableBootstrapCredentialError,
]);
export type BootstrapCredentialInvalidError = typeof BootstrapCredentialInvalidError.Type;

export class ActivePairingLinksLoadError extends Schema.TaggedError<ActivePairingLinksLoadError>()(
  "ActivePairingLinksLoadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to load active pairing links.";
  }
}

export class PairingLinkRevokeError extends Schema.TaggedError<PairingLinkRevokeError>()(
  "PairingLinkRevokeError",
  {
    pairingLinkId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to revoke pairing link '${this.pairingLinkId}'.`;
  }
}

export class PairingCredentialIssueError extends Schema.TaggedError<PairingCredentialIssueError>()(
  "PairingCredentialIssueError",
  {
    pairingLinkId: Schema.String,
    subject: Schema.String,
    label: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to issue pairing credential '${this.pairingLinkId}' for '${this.subject}'.`;
  }
}

export class PairingCredentialRandomGenerationError extends Schema.TaggedError<PairingCredentialRandomGenerationError>()(
  "PairingCredentialRandomGenerationError",
  {
    operation: Schema.Literals(["generate-id", "generate-token", "generate-rtc-mailbox"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to generate pairing credential data during '${this.operation}'.`;
  }
}

export class BootstrapCredentialConsumeError extends Schema.TaggedError<BootstrapCredentialConsumeError>()(
  "BootstrapCredentialConsumeError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to consume bootstrap credential.";
  }
}

export class BootstrapCredentialConsumeAvailableError extends Schema.TaggedError<BootstrapCredentialConsumeAvailableError>()(
  "BootstrapCredentialConsumeAvailableError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to atomically consume an available bootstrap credential.";
  }
}

export class UnspentPairingLinksRevokeError extends Schema.TaggedError<UnspentPairingLinksRevokeError>()(
  "UnspentPairingLinksRevokeError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to revoke unspent pairing links.";
  }
}

export class BootstrapCredentialLookupError extends Schema.TaggedError<BootstrapCredentialLookupError>()(
  "BootstrapCredentialLookupError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to look up bootstrap credential state.";
  }
}

export const BootstrapCredentialInternalError = Schema.Union([
  ActivePairingLinksLoadError,
  PairingLinkRevokeError,
  PairingCredentialIssueError,
  PairingCredentialRandomGenerationError,
  BootstrapCredentialConsumeError,
  BootstrapCredentialConsumeAvailableError,
  BootstrapCredentialLookupError,
  UnspentPairingLinksRevokeError,
]);
export type BootstrapCredentialInternalError = typeof BootstrapCredentialInternalError.Type;
export const isBootstrapCredentialInternalError = Schema.is(BootstrapCredentialInternalError);

export const BootstrapCredentialError = Schema.Union([
  BootstrapCredentialInvalidError,
  BootstrapCredentialInternalError,
  BootstrapCredentialScopeNotGrantedError,
]);
export type BootstrapCredentialError = typeof BootstrapCredentialError.Type;

export interface IssuedBootstrapCredential {
  readonly id: string;
  readonly credential: string;
  readonly label?: string;
  readonly proofKeyThumbprint?: string;
  readonly expiresAt: DateTime.Utc;
}

export type BootstrapCredentialChange =
  | {
      readonly type: "pairingLinkUpserted";
      readonly pairingLink: AuthPairingLink;
    }
  | {
      readonly type: "pairingLinkRemoved";
      readonly id: string;
    };

export class PairingGrantStore extends Context.Service<
  PairingGrantStore,
  {
    readonly issueOneTimeToken: (input?: {
      readonly ttl?: Duration.Duration;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly subject?: string;
      readonly label?: string;
      readonly proofKeyThumbprint?: string;
      readonly purpose?: "startup";
      /** Issues a hidden `<LEVEL>-` code that only an agent sign-in at this level can spend. */
      readonly mcpApproval?: AuthMcpClientAccess;
    }) => Effect.Effect<IssuedBootstrapCredential, BootstrapCredentialInternalError>;
    /** Unspent links bound to this device key, which die with the key's sessions. */
    readonly revokeUnspentForProofKey: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<void, BootstrapCredentialInternalError>;
    /** "Revoke all others": every unspent link except those bound to the caller's own key. */
    readonly revokeUnspentExcept: (
      keepProofKeyThumbprint: string | null,
    ) => Effect.Effect<void, BootstrapCredentialInternalError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<AuthPairingLink>,
      BootstrapCredentialInternalError
    >;
    readonly streamChanges: Stream.Stream<BootstrapCredentialChange>;
    readonly revoke: (id: string) => Effect.Effect<boolean, BootstrapCredentialInternalError>;
    readonly consume: (
      credential: string,
      input?: {
        readonly proofKeyThumbprint?: string;
        readonly requestedScopes?: ReadonlyArray<AuthEnvironmentScope>;
        /** All scopes must be granted; requestedScopes only requires an overlap for OAuth. */
        readonly requiredScopes?: ReadonlyArray<AuthEnvironmentScope>;
        readonly allowedSubject?: string;
      },
    ) => Effect.Effect<BootstrapGrant, BootstrapCredentialError>;
    /**
     * Spends a plain, unbound pairing link for an RTC device. Other grants (desktop bootstrap,
     * startup, approval, peer-link and key-bound codes) are refused without being spent.
     */
    readonly consumeRtcPairingLink: (
      credential: string,
    ) => Effect.Effect<
      BootstrapGrant,
      | BootstrapCredentialInvalidError
      | BootstrapCredentialNotRtcPairableError
      | BootstrapCredentialInternalError
    >;
    /** Unspent links an RTC client can pair with, with their pairing mailboxes. Never sent to clients. */
    readonly listRtcPairingLinks: () => Effect.Effect<
      ReadonlyArray<AuthPairingLinks.AuthRtcPairingLinkRecord>,
      BootstrapCredentialInternalError
    >;
  }
>()("t3/auth/PairingGrantStore") {}

interface StoredBootstrapGrant extends BootstrapGrant {
  readonly remainingUses: number | "unbounded";
}

type ConsumeResult =
  | {
      readonly _tag: "error";
      readonly reason: "not-found" | "expired" | "scope-not-granted";
      readonly error: BootstrapCredentialError;
    }
  | {
      readonly _tag: "success";
      readonly grant: BootstrapGrant;
    };

const DEFAULT_ONE_TIME_TOKEN_TTL_MINUTES = Duration.minutes(5);
/** Links from "Pair a device", the CLI and peer client pairing; other subjects mark special grants. */
const PLAIN_PAIRING_LINK_SUBJECT = "one-time-token";

const toPairingLink = (row: AuthPairingLinks.AuthPairingLinkRecord): AuthPairingLink => ({
  id: row.id,
  scopes: row.scopes,
  subject: row.subject,
  ...(row.label ? { label: row.label } : {}),
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
});
const DESKTOP_BOOTSTRAP_TTL_HOURS = Duration.hours(24);
const DEV_STARTUP_TTL_HOURS = Duration.hours(24);
const PAIRING_TOKEN_REJECTION_LIMIT =
  Math.floor(256 / PAIRING_CODE_ALPHABET.length) * PAIRING_CODE_ALPHABET.length;

const PAIRING_TOKEN_PATTERN = new RegExp(
  `^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`,
  "i",
);

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
  const seededGrantsRef = yield* Ref.make(new Map<string, StoredBootstrapGrant>());
  const changesPubSub = yield* PubSub.unbounded<BootstrapCredentialChange>();
  const generatePairingToken = Effect.gen(function* () {
    let credential = "";
    while (credential.length < PAIRING_CODE_LENGTH) {
      const bytes = yield* random
        .randomBytes(PAIRING_CODE_LENGTH)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PairingCredentialRandomGenerationError({ operation: "generate-token", cause }),
          ),
        );
      for (const byte of bytes) {
        if (byte >= PAIRING_TOKEN_REJECTION_LIMIT) {
          continue;
        }
        credential += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length]!;
        if (credential.length === PAIRING_CODE_LENGTH) {
          return credential;
        }
      }
    }
    return credential;
  });

  const seedGrant = (credential: string, grant: StoredBootstrapGrant) =>
    Ref.update(seededGrantsRef, (current) => {
      const next = new Map(current);
      next.set(credential, grant);
      return next;
    });

  const emitUpsert = (pairingLink: AuthPairingLink) =>
    PubSub.publish(changesPubSub, {
      type: "pairingLinkUpserted",
      pairingLink,
    }).pipe(Effect.asVoid);

  const emitRemoved = (id: string) =>
    PubSub.publish(changesPubSub, {
      type: "pairingLinkRemoved",
      id,
    }).pipe(Effect.asVoid);

  // Accept tokens derived from the rotating desktop secret; older desktops send only a token.
  const desktopBootstrapSecret = config.desktopBootstrapSecret;
  const mac = yield* Mac.Mac;
  const consumeRotatingDesktopToken = (credential: string, nowMs: number) =>
    desktopBootstrapSecret === undefined
      ? Effect.succeed(false)
      : isValidDesktopBootstrapToken(desktopBootstrapSecret, credential, nowMs).pipe(
          Effect.provideService(Mac.Mac, mac),
        );

  if (config.desktopBootstrapToken && desktopBootstrapSecret === undefined) {
    const now = yield* DateTime.now;
    yield* seedGrant(config.desktopBootstrapToken, {
      method: "desktop-bootstrap",
      scopes: AuthStandardClientScopes,
      subject: "desktop-bootstrap",
      expiresAt: DateTime.add(now, {
        milliseconds: Duration.toMillis(DESKTOP_BOOTSTRAP_TTL_HOURS),
      }),
      // Reloads and expired bearer sessions must be able to re-exchange the desktop seed.
      remainingUses: "unbounded",
    });
  }

  const listActive: PairingGrantStore["Service"]["listActive"] = Effect.fn(
    "PairingGrantStore.listActive",
  )(
    function* () {
      const now = yield* DateTime.now;
      const rows = yield* pairingLinks.listActive({ now });
      return rows.map(toPairingLink);
    },
    Effect.mapError((cause) => new ActivePairingLinksLoadError({ cause })),
  );

  const revoke: PairingGrantStore["Service"]["revoke"] = Effect.fn("PairingGrantStore.revoke")(
    function* (id) {
      const revokedAt = yield* DateTime.now;
      const revoked = yield* pairingLinks
        .revoke({
          id,
          revokedAt,
        })
        .pipe(Effect.mapError((cause) => new PairingLinkRevokeError({ pairingLinkId: id, cause })));
      if (revoked) {
        yield* emitRemoved(id);
      }
      return revoked;
    },
  );

  const issueOneTimeToken: PairingGrantStore["Service"]["issueOneTimeToken"] = Effect.fn(
    "PairingGrantStore.issueOneTimeToken",
  )(function* (input) {
    const id = yield* random
      .uuidV4()
      .pipe(
        Effect.mapError(
          (cause) =>
            new PairingCredentialRandomGenerationError({ operation: "generate-id", cause }),
        ),
      );
    const token = yield* generatePairingToken;
    const mcpApproval = input?.mcpApproval;
    const credential = mcpApproval ? mcpApprovalCode(mcpApproval, token) : token;
    const isDevStartupToken = config.devUrl !== undefined && input?.purpose === "startup";
    const ttl =
      input?.ttl ??
      (isDevStartupToken ? DEV_STARTUP_TTL_HOURS : DEFAULT_ONE_TIME_TOKEN_TTL_MINUTES);
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { milliseconds: Duration.toMillis(ttl) });
    const issued: IssuedBootstrapCredential = {
      id,
      credential,
      ...(input?.label ? { label: input.label } : {}),
      ...(input?.proofKeyThumbprint ? { proofKeyThumbprint: input.proofKeyThumbprint } : {}),
      expiresAt,
    };
    const subject = mcpApproval
      ? `${AuthPairingLinks.MCP_APPROVAL_SUBJECT_PREFIX}${mcpApproval}`
      : (input?.subject ?? "one-time-token");
    const rtcMailboxId =
      subject === PLAIN_PAIRING_LINK_SUBJECT && !input?.proofKeyThumbprint
        ? Base64Url.encode(
            yield* random.randomBytes(16).pipe(
              Effect.mapError(
                (cause) =>
                  new PairingCredentialRandomGenerationError({
                    operation: "generate-rtc-mailbox",
                    cause,
                  }),
              ),
            ),
          )
        : undefined;
    yield* pairingLinks
      .create({
        id,
        credential,
        method: "one-time-token",
        scopes: input?.scopes ?? AuthStandardClientScopes,
        subject,
        label: input?.label ?? null,
        proofKeyThumbprint: input?.proofKeyThumbprint ?? null,
        ...(rtcMailboxId === undefined ? {} : { rtcMailboxId }),
        createdAt: now,
        expiresAt: expiresAt,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PairingCredentialIssueError({
              pairingLinkId: id,
              subject,
              ...(input?.label ? { label: input.label } : {}),
              cause,
            }),
        ),
      );
    // Purpose-bound codes stay out of the pairing links and QR codes that clients show.
    if (!subject.startsWith(AuthPairingLinks.MCP_APPROVAL_SUBJECT_PREFIX)) {
      yield* emitUpsert({
        id,
        scopes: input?.scopes ?? AuthStandardClientScopes,
        subject,
        ...(input?.label ? { label: input.label } : {}),
        createdAt: now,
        expiresAt,
      });
    }
    return issued;
  });

  const consume: PairingGrantStore["Service"]["consume"] = Effect.fn("PairingGrantStore.consume")(
    function* (credential, input) {
      const now = yield* DateTime.now;
      if (yield* consumeRotatingDesktopToken(credential, now.epochMilliseconds)) {
        return {
          method: "desktop-bootstrap",
          scopes: AuthStandardClientScopes,
          subject: "desktop-bootstrap",
          expiresAt: DateTime.add(now, {
            milliseconds: DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
          }),
        } satisfies BootstrapGrant;
      }
      const seededResult: ConsumeResult = yield* Ref.modify(
        seededGrantsRef,
        (current): readonly [ConsumeResult, Map<string, StoredBootstrapGrant>] => {
          const grant = current.get(credential);
          if (!grant) {
            return [
              {
                _tag: "error",
                reason: "not-found",
                error: new UnknownBootstrapCredentialError({}),
              },
              current,
            ];
          }

          const next = new Map(current);
          if (DateTime.isGreaterThanOrEqualTo(now, grant.expiresAt)) {
            next.delete(credential);
            return [
              {
                _tag: "error",
                reason: "expired",
                error: new ExpiredBootstrapCredentialError({}),
              },
              next,
            ];
          }

          if (grant.proofKeyThumbprint && grant.proofKeyThumbprint !== input?.proofKeyThumbprint) {
            return [
              {
                _tag: "error",
                reason: "not-found",
                error: new BootstrapCredentialProofKeyMismatchError({}),
              },
              next,
            ];
          }

          if (
            (input?.requestedScopes !== undefined &&
              !input.requestedScopes.some((scope) => grant.scopes.includes(scope))) ||
            (input?.requiredScopes !== undefined &&
              !input.requiredScopes.every((scope) => grant.scopes.includes(scope)))
          ) {
            return [
              {
                _tag: "error",
                reason: "scope-not-granted",
                error: new BootstrapCredentialScopeNotGrantedError({}),
              },
              current,
            ];
          }

          const remainingUses = grant.remainingUses;
          if (typeof remainingUses === "number") {
            if (remainingUses <= 1) {
              next.delete(credential);
            } else {
              next.set(credential, {
                ...grant,
                remainingUses: remainingUses - 1,
              });
            }
          }

          return [
            {
              _tag: "success",
              grant: {
                method: grant.method,
                scopes: grant.scopes,
                subject: grant.subject,
                ...(grant.label ? { label: grant.label } : {}),
                ...(grant.proofKeyThumbprint
                  ? { proofKeyThumbprint: grant.proofKeyThumbprint }
                  : {}),
                expiresAt: grant.expiresAt,
              } satisfies BootstrapGrant,
            },
            next,
          ];
        },
      );

      if (seededResult._tag === "success") {
        return seededResult.grant;
      }
      if (seededResult.reason !== "not-found") {
        return yield* seededResult.error;
      }

      // Only credentials in the issued pairing-code formats are case-insensitive.
      // People type codes in groups such as XXXX-XXXX-XXXX.
      const compactCredential = credential.replace(/[\s-]/g, "");
      const pairingCredential = PAIRING_TOKEN_PATTERN.test(compactCredential)
        ? compactCredential.toUpperCase()
        : (parseMcpApprovalCode(credential)?.code ?? credential);

      // Check scopes in the UPDATE so rejected requests cannot spend one-time links.
      const consumed = yield* pairingLinks
        .consumeAvailable({
          credential: pairingCredential,
          proofKeyThumbprint: input?.proofKeyThumbprint ?? null,
          ...(input?.requestedScopes !== undefined
            ? { requestedScopes: input.requestedScopes }
            : {}),
          ...(input?.requiredScopes !== undefined ? { requiredScopes: input.requiredScopes } : {}),
          ...(input?.allowedSubject ? { allowedSubject: input.allowedSubject } : {}),
          consumedAt: now,
          now,
        })
        .pipe(Effect.mapError((cause) => new BootstrapCredentialConsumeAvailableError({ cause })));

      if (Option.isSome(consumed)) {
        if (!consumed.value.subject.startsWith(AuthPairingLinks.MCP_APPROVAL_SUBJECT_PREFIX)) {
          yield* emitRemoved(consumed.value.id);
        }
        return {
          method: consumed.value.method,
          scopes: consumed.value.scopes,
          subject: consumed.value.subject,
          ...(consumed.value.label ? { label: consumed.value.label } : {}),
          ...(consumed.value.proofKeyThumbprint
            ? { proofKeyThumbprint: consumed.value.proofKeyThumbprint }
            : {}),
          expiresAt: consumed.value.expiresAt,
        } satisfies BootstrapGrant;
      }

      const matching = yield* pairingLinks
        .getByCredential({ credential: pairingCredential })
        .pipe(Effect.mapError((cause) => new BootstrapCredentialLookupError({ cause })));
      if (Option.isNone(matching)) {
        return yield* new UnknownBootstrapCredentialError({});
      }

      if (matching.value.revokedAt !== null) {
        return yield* new UnavailableBootstrapCredentialError({});
      }

      if (matching.value.consumedAt !== null) {
        return yield* new UnknownBootstrapCredentialError({});
      }

      if (DateTime.isGreaterThanOrEqualTo(now, matching.value.expiresAt)) {
        return yield* new ExpiredBootstrapCredentialError({});
      }

      if (
        matching.value.proofKeyThumbprint !== null &&
        matching.value.proofKeyThumbprint !== input?.proofKeyThumbprint
      ) {
        return yield* new BootstrapCredentialProofKeyMismatchError({});
      }

      if (
        (input?.requestedScopes !== undefined &&
          !input.requestedScopes.some((scope) => matching.value.scopes.includes(scope))) ||
        (input?.requiredScopes !== undefined &&
          !input.requiredScopes.every((scope) => matching.value.scopes.includes(scope)))
      ) {
        return yield* new BootstrapCredentialScopeNotGrantedError({});
      }

      return yield* new UnavailableBootstrapCredentialError({});
    },
  );

  const consumeRtcPairingLink: PairingGrantStore["Service"]["consumeRtcPairingLink"] = Effect.fn(
    "PairingGrantStore.consumeRtcPairingLink",
  )(function* (credential) {
    const compactCredential = credential.replace(/[\s-]/g, "");
    if (!PAIRING_TOKEN_PATTERN.test(compactCredential)) {
      return yield* new UnknownBootstrapCredentialError({});
    }
    const pairingCredential = compactCredential.toUpperCase();
    const now = yield* DateTime.now;
    const consumed = yield* pairingLinks
      .consumeAvailable({
        credential: pairingCredential,
        proofKeyThumbprint: null,
        rtcPairingOnly: true,
        consumedAt: now,
        now,
      })
      .pipe(Effect.mapError((cause) => new BootstrapCredentialConsumeAvailableError({ cause })));
    if (Option.isSome(consumed)) {
      yield* emitRemoved(consumed.value.id);
      return {
        method: consumed.value.method,
        scopes: consumed.value.scopes,
        subject: consumed.value.subject,
        ...(consumed.value.label ? { label: consumed.value.label } : {}),
        expiresAt: consumed.value.expiresAt,
      } satisfies BootstrapGrant;
    }
    const matching = yield* pairingLinks
      .getByCredential({ credential: pairingCredential })
      .pipe(Effect.mapError((cause) => new BootstrapCredentialLookupError({ cause })));
    if (Option.isNone(matching) || matching.value.consumedAt !== null) {
      return yield* new UnknownBootstrapCredentialError({});
    }
    if (matching.value.revokedAt !== null) {
      return yield* new UnavailableBootstrapCredentialError({});
    }
    if (DateTime.isGreaterThanOrEqualTo(now, matching.value.expiresAt)) {
      return yield* new ExpiredBootstrapCredentialError({});
    }
    return yield* new BootstrapCredentialNotRtcPairableError({});
  });

  const listRtcPairingLinks: PairingGrantStore["Service"]["listRtcPairingLinks"] = Effect.fn(
    "PairingGrantStore.listRtcPairingLinks",
  )(
    function* () {
      return yield* pairingLinks.listActiveRtc({ now: yield* DateTime.now });
    },
    Effect.mapError((cause) => new ActivePairingLinksLoadError({ cause })),
  );

  // A credential minted before revocation is still spendable, so it goes with the sessions.
  const revokeUnspentLinks = Effect.fn("PairingGrantStore.revokeUnspentLinks")(function* (
    input: Omit<AuthPairingLinks.RevokeUnspentByProofKeyInput, "revokedAt">,
  ) {
    const revokedAt = yield* DateTime.now;
    const ids = yield* pairingLinks
      .revokeUnspentByProofKey({ ...input, revokedAt })
      .pipe(Effect.mapError((cause) => new UnspentPairingLinksRevokeError({ cause })));
    yield* Effect.forEach(ids, emitRemoved, { discard: true });
  });

  const revokeUnspentForProofKey: PairingGrantStore["Service"]["revokeUnspentForProofKey"] = (
    proofKeyThumbprint,
  ) =>
    revokeUnspentLinks({ proofKeyThumbprint, keepProofKeyThumbprint: null, includeUnbound: false });

  const revokeUnspentExcept: PairingGrantStore["Service"]["revokeUnspentExcept"] = (
    keepProofKeyThumbprint,
  ) =>
    revokeUnspentLinks({ proofKeyThumbprint: null, keepProofKeyThumbprint, includeUnbound: true });

  return PairingGrantStore.of({
    issueOneTimeToken,
    revokeUnspentForProofKey,
    revokeUnspentExcept,
    listActive,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    revoke,
    consume,
    consumeRtcPairingLink,
    listRtcPairingLinks,
  });
});

export const layer = Layer.effect(PairingGrantStore, make).pipe(
  Layer.provideMerge(AuthPairingLinks.layer),
);
