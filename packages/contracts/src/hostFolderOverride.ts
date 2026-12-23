import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A sandboxed server sees a host folder only once the user grants it with a Flatpak override on
 * the host: the commands to grant and later revoke it, or why the app won't compose one. The
 * commands are for agents: a client shows its own (`hostFolderCommand`), built from `path`.
 */
export const HostFolderOverride = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("command"),
    path: TrimmedNonEmptyString,
    grantCommand: TrimmedNonEmptyString,
    revokeCommand: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    path: Schema.String,
    reason: TrimmedNonEmptyString,
  }),
]);
export type HostFolderOverride = typeof HostFolderOverride.Type;
