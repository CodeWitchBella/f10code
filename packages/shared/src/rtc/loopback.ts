import { SPEECH_SYNTHESIS_AUDIO_PATH } from "@t3tools/contracts";

/**
 * What a mobile loopback bridge may forward over an RTC route's "http" channel: read-only loads
 * (signed assets, the read-aloud stream), matched against path and query. Any other app on the
 * phone can reach loopback, so nothing that changes state or carries a session belongs here.
 *
 * @public
 */
export const RTC_LOOPBACK_READ_PREFIXES: ReadonlyArray<string> = [
  "/api/assets/",
  `${SPEECH_SYNTHESIS_AUDIO_PATH}?`,
];
