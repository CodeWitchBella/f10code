import {
  type GuestShareView,
  type GuestThread,
  guestShareLabel,
  guestSharesInside,
} from "@t3tools/client-runtime/state/guest-share";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestShareSummary } from "@t3tools/contracts/guestShare";
import { useGT, useMessages } from "gt-react";
import { LinkIcon, UnlinkIcon, UserIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useGuestShareView } from "./guestShareActions";

/** A chain for a link someone can still join by, a person for a guest who is in, or both. */
export function GuestShareIcons({
  view,
}: {
  readonly view: Pick<GuestShareView, "status" | "linkOpen">;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5",
        view.status === "ended" || view.status === "closed"
          ? "text-muted-foreground"
          : "text-guest-foreground",
      )}
    >
      {view.status === "joined" || view.status === "ended" ? (
        <UserIcon className="size-3 shrink-0" />
      ) : null}
      {view.status === "closed" ? <UnlinkIcon className="size-3 shrink-0" /> : null}
      {view.linkOpen ? <LinkIcon className="size-3 shrink-0" /> : null}
    </span>
  );
}

/**
 * Marks a shared thread in a list. `named` also writes the guest's name, where the line has room
 * to give.
 */
export function SidebarGuestShareSign(props: {
  readonly environmentId: EnvironmentId;
  readonly share: ThreadGuestShareSummary | null | undefined;
  readonly named?: boolean;
}) {
  const m = useMessages();
  const view = useGuestShareView(props.environmentId, props.share);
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
  readonly environmentId: EnvironmentId;
  readonly share: ThreadGuestShareSummary | null | undefined;
}) {
  const m = useMessages();
  const view = useGuestShareView(props.environmentId, props.share);
  if (view === null) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <GuestShareIcons view={view} />
      <div className="min-w-0 truncate text-foreground/75">{m(guestShareLabel(view))}</div>
    </div>
  );
}

/** Says on a shelf's header that a thread inside is shared, as the rows can be out of sight. */
export function SidebarShelfGuestSign({
  threads,
}: {
  readonly threads: ReadonlyArray<GuestThread>;
}) {
  const gt = useGT();
  const inside = guestSharesInside(threads);
  const status = useSyncExternalStore(inside.subscribe, inside.getSnapshot);
  if (status === null) return null;
  const label =
    status === "joined"
      ? gt`A guest is in a thread here`
      : gt`A thread here has an open guest link`;
  return (
    <SharedTooltipTrigger
      render={<span role="img" aria-label={label} data-guest-share={status} className="flex" />}
      side="top"
      label={label}
    >
      <GuestShareIcons view={{ status, linkOpen: status === "open" }} />
    </SharedTooltipTrigger>
  );
}
