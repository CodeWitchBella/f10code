import { useAtomValue } from "@effect/atom-react";
import { releaseTrackOf, type ReleaseTrack } from "@t3tools/shared/cliRelease";

import { APP_RELEASE_TRACK, APP_VERSION } from "~/branding";
import { primaryServerConfigAtom } from "./server";

/** The track this app follows. A page a server serves follows that server's. */
export function useAppReleaseTrack(): ReleaseTrack {
  const served = useAtomValue(primaryServerConfigAtom)?.environment.releaseTrack;
  return releaseTrackOf(APP_VERSION, APP_RELEASE_TRACK ?? served);
}
