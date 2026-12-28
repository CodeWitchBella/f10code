import { type GuestShareView, guestShareLabel } from "@t3tools/client-runtime/state/guest-share";
import type { ThreadGuestShareSummary } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { LinkIcon, UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useGuestShareView } from "./guestShareActions";

/** A chain for a link someone can still join by, a person for a guest who is in, or both. */
export function GuestShareIcons({ view }: { readonly view: GuestShareView }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5",
        view.status === "ended" ? "text-muted-foreground" : "text-guest-foreground",
      )}
    >
      {view.status === "open" ? null : <UserIcon className="size-3 shrink-0" />}
      {view.linkOpen ? <LinkIcon className="size-3 shrink-0" /> : null}
    </span>
  );
}

/**
 * Marks a shared thread in a list. `named` also writes the guest's name, where the line has room
 * to give.
 */
export function SidebarGuestShareSign(props: {
  readonly share: ThreadGuestShareSummary | null | undefined;
  readonly named?: boolean;
}) {
  const m = useMessages();
  const view = useGuestShareView(props.share);
  if (view === null) return null;
  const label = m(guestShareLabel(view));
  const named = props.named === true && view.guestName !== null;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          data-guest-share={view.status}
          className={cn(
            "inline-flex items-center gap-1",
            // Room for both icons; the name gives way first.
            named ? "min-w-7 shrink-[4]" : "shrink-0",
          )}
        />
      }
      side="top"
      label={label}
    >
      <GuestShareIcons view={view} />
      {named ? (
        // The row's controls need the room on hover, and its card has the name then.
        <span
          className={cn(
            "min-w-0 max-w-16 truncate text-xs group-any-hover/sidebar-row:hidden",
            view.status === "ended" ? "text-secondary-label" : "text-guest-foreground",
          )}
        >
          {view.guestName}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

/** The same in words, for the row's card. */
export function SidebarGuestShareLine(props: {
  readonly share: ThreadGuestShareSummary | null | undefined;
}) {
  const m = useMessages();
  const view = useGuestShareView(props.share);
  if (view === null) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <GuestShareIcons view={view} />
      <div className="min-w-0 truncate text-foreground/75">{m(guestShareLabel(view))}</div>
    </div>
  );
}
