import type { HostSessionOutcome } from "@t3tools/client-runtime/connection";
import { type M, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";

/** Says so when a removed environment or route may still have this device's session. */
export function noticeHostSession(environment: string, session: HostSessionOutcome, m: M) {
  if (session !== "left") return;
  Dialog.alert(
    m(msg`${{ environment }} may still list this device`),
    m(
      msg`It was removed here, but its session on ${{ environment }} could not be ended. It ends by itself after 30 days without use. To end it now, remove this device there, in Settings → Sharing & access.`,
    ),
  );
}
