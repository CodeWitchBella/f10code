import type { AuthClientPresentationMetadata } from "@t3tools/contracts/auth";
import type { RtcEnvironmentPins } from "@t3tools/contracts/rtc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ConnectionAttemptError } from "../connection/model.ts";
import type { RtcDialError, RtcSignalingTransport } from "../rtc/dialer.ts";
import type { RtcKeys } from "@t3tools/shared/rtc/protocol";

/**
 * A random id this client keeps across launches. Environments it connects to
 * record its hash, so two environments opened from one device share an owner
 * in analytics even when nobody is signed in.
 */
export class AnalyticsDevice extends Context.Reference<{
  /** False keeps every client field off the socket URL. F10 has no analytics, so no client asks. */
  readonly enabled?: () => boolean;
  readonly id: Effect.Effect<Option.Option<string>>;
  /** Names of the Labs toggles that are on in this client. Empty unless the client is at Full. */
  readonly labs?: () => ReadonlyArray<string>;
}>("@t3tools/client-runtime/platform/capabilities/AnalyticsDevice", {
  defaultValue: () => ({ enabled: () => false, id: Effect.succeedNone }),
}) {}

/**
 * The client's timeline draws history gaps. A thread whose newest turn is too long to load
 * then opens with that turn's prompt, a gap, and its latest rows.
 */
export class TimelineHistoryGaps extends Context.Reference<boolean>(
  "@t3tools/client-runtime/platform/capabilities/TimelineHistoryGaps",
  { defaultValue: () => false },
) {}

export class ClientPresentation extends Context.Service<
  ClientPresentation,
  {
    readonly metadata: AuthClientPresentationMetadata;
  }
>()("@t3tools/client-runtime/platform/capabilities/ClientPresentation") {}

export class PrimaryEnvironmentAuth extends Context.Service<
  PrimaryEnvironmentAuth,
  {
    readonly bearerToken: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/PrimaryEnvironmentAuth") {}

/**
 * The desktop window's own environment runs under its gateway: the primary dials it over WebRTC,
 * signaled through the desktop app. Only the platform provides this, so no pairing link or saved
 * route can choose the local transport.
 */
export class PrimaryEnvironmentRtc extends Context.Service<
  PrimaryEnvironmentRtc,
  {
    /** From the window's bootstrap pairing. */
    readonly credentials: Effect.Effect<
      { readonly pins: RtcEnvironmentPins; readonly keys: RtcKeys },
      ConnectionAttemptError
    >;
    readonly signaling: RtcSignalingTransport;
    readonly onDialError: (error: RtcDialError) => void;
  }
>()("@t3tools/client-runtime/platform/capabilities/PrimaryEnvironmentRtc") {}
