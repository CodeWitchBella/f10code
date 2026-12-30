import { vmPageBlockedNotice, vmPageStillBlocked } from "@t3tools/client-runtime/vm-access";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VmPageBlockedHost } from "@t3tools/contracts/vm";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { Button, InlineButton } from "../ui/button";
import { confirmVmAllow } from "./confirmVmAllow";
import { useVmAccess } from "./useVmAccess";

/**
 * Says next to a VM thread's page which download-only hosts it was refused, and lets the user allow
 * them. Goes in the layout beside the page, never over it.
 */
export function PageBlockedNotice({
  threadRef,
  blockedHosts,
  onAllowed,
  onDismiss,
  className,
}: {
  /** The thread that the page is from: its access decides. */
  readonly threadRef: ScopedThreadRef;
  readonly blockedHosts: ReadonlyArray<VmPageBlockedHost>;
  /** Loads the page again. */
  readonly onAllowed: () => void;
  readonly onDismiss?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { savedView, canManage, change, saving, saveError } = useVmAccess({
    kind: "thread",
    ...threadRef,
  });
  const { title, detail, allow } = vmPageBlockedNotice(blockedHosts, canManage, m);
  const blocked = savedView === null ? null : vmPageStillBlocked(savedView, blockedHosts);
  const [wasBlocked, setWasBlocked] = useState(false);
  if (blocked === true && !wasBlocked) setWasBlocked(true);
  const allowing = useRef(false);
  const allowedElsewhere = useEffectEvent(() => {
    if (!allowing.current) onAllowed();
  });
  const lifted = wasBlocked && blocked === false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the page's document when another client or the access panel allows its hosts
  useEffect(() => {
    if (lifted) allowedElsewhere();
  }, [lifted]);
  return (
    <div
      role="status"
      className={cn("flex items-start gap-2 text-muted-foreground text-xs leading-4", className)}
      data-vm-page-blocked
    >
      <p className="min-w-0 flex-1 wrap-anywhere">
        {title}. {detail}{" "}
        {allow === null ? null : (
          <InlineButton
            disabled={saving}
            onClick={async () => {
              if (!(await confirmVmAllow(allow))) return;
              allowing.current = true;
              const saved = await change(allow.change);
              // Also after this notice is gone, which can be before the answer.
              if (saved) onAllowed();
              allowing.current = false;
            }}
          >
            <T>Allow all requests</T>
          </InlineButton>
        )}
        {saveError === null ? null : (
          <span className="text-destructive-foreground"> {saveError}</span>
        )}
      </p>
      {onDismiss === undefined ? null : (
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Dismiss`} onClick={onDismiss}>
          <XIcon />
        </Button>
      )}
    </div>
  );
}
