import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import { readServerFile } from "../app/readServerFile.ts";

const KEY = "allowNonEssentialConnections";
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ [KEY]: Schema.optionalKey(Schema.Boolean) })),
);

/**
 * The local environment's setting while its server is turned off and can't say it. Anything
 * unreadable counts as off.
 */
export const readLocalNonEssentialConnections = Effect.gen(function* () {
  const { serverSettingsPath } = yield* DesktopEnvironment.DesktopEnvironment;
  const policy = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read;
  const managed = policy?.document.settings?.[KEY];
  if (managed?.locked) return managed.value === true;
  const raw = yield* readServerFile(serverSettingsPath).pipe(
    Effect.catchTags({
      ServerFileReadError: (error) => (error.missing ? Effect.succeed("{}") : Effect.fail(error)),
    }),
  );
  const settings = yield* decodeSettings(raw);
  return settings[KEY] ?? (managed === undefined || managed.value === true);
}).pipe(
  Effect.catch((cause) =>
    Effect.logWarning("Could not read the local environment's privacy setting.", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);
