import * as Context from "effect/Context";

import type { ConnectionRoute } from "./catalog.ts";
import { DIRECT_CONNECTIONS } from "./directConnectionsSwitch.ts";
import type { ConnectionTarget } from "./model.ts";

export { DIRECT_CONNECTIONS };

/** What connection services read, once, when they are built. Only tests provide another value. */
export class DirectConnections extends Context.Reference<boolean>(
  "@t3tools/client-runtime/connection/directConnections/DirectConnections",
  { defaultValue: () => DIRECT_CONNECTIONS },
) {}

/** The desktop's own backends beside its primary one, such as WSL. */
export const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

/** Only the platform may supply these; anything saved that claims to be one is forged. */
export const isPlatformOnlyTarget = (target: ConnectionTarget): boolean =>
  target._tag === "BearerConnectionTarget" &&
  target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX);

/** A saved connection to another machine's address, as opposed to this desktop's own backends. */
export const isDirectTarget = (target: ConnectionTarget): boolean =>
  target._tag === "BearerConnectionTarget" && !isPlatformOnlyTarget(target);

/** A saved route that can't connect anymore: a direct address, or an old SSH tunnel. */
export const isRetiredRoute = (
  { target }: Pick<ConnectionRoute, "target">,
  directConnections = DIRECT_CONNECTIONS,
): boolean =>
  target._tag === "SshConnectionTarget" || (!directConnections && isDirectTarget(target));
