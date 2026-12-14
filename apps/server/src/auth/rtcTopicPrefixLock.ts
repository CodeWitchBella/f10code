import { ServerSettingsError } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as AuthSessions from "../persistence/AuthSessions.ts";

/**
 * Paired devices' mailboxes live under the topic prefix the ntfy ACL grants, so the prefix stays
 * as it is until every RTC device is revoked.
 */
export const ensureRtcTopicPrefixChangeAllowed = Effect.fn("ensureRtcTopicPrefixChangeAllowed")(
  function* (input: {
    readonly currentTopicPrefix: string;
    readonly nextTopicPrefix: string;
    readonly settingsPath: string;
  }) {
    if (input.nextTopicPrefix === input.currentTopicPrefix) return;
    const authSessions = yield* AuthSessions.AuthSessionRepository;
    const devices = yield* authSessions.listLiveRtcDevices({ now: yield* DateTime.now }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath: input.settingsPath,
            operation: "check-rtc-devices",
            cause,
          }),
      ),
    );
    if (devices.length > 0) {
      return yield* new ServerSettingsError({
        settingsPath: input.settingsPath,
        operation: "change-rtc-topic-prefix",
      });
    }
  },
);
