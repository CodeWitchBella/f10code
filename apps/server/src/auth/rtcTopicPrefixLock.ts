import { ServerSettingsError, type ServerSettingsPatch } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as EnvironmentAuth from "./EnvironmentAuth.ts";

/**
 * Paired devices' mailboxes live under the topic prefix the ntfy ACL grants, so the prefix stays
 * as it is until every RTC device is revoked.
 */
export const ensureRtcTopicPrefixChangeAllowed = Effect.fn("ensureRtcTopicPrefixChangeAllowed")(
  function* (input: {
    readonly patch: Pick<ServerSettingsPatch, "rtcSignaling">;
    readonly currentTopicPrefix: string;
    readonly settingsPath: string;
  }) {
    const nextTopicPrefix = input.patch.rtcSignaling?.topicPrefix;
    if (nextTopicPrefix === undefined || nextTopicPrefix === input.currentTopicPrefix) return;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const devices = yield* serverAuth.listRtcDevices().pipe(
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
