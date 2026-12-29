import {
  type GuestShareView,
  type GuestThread,
  guestSharesInside,
} from "@t3tools/client-runtime/state/guest-share";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const QUIET: ReadonlySet<GuestShareView["status"]> = new Set(["ended", "closed"]);

/**
 * A chain for a link someone can still join by, a person for a guest who is in, or both. The row
 * or header around it says the same in its accessibility label.
 */
export function GuestShareIcons(props: {
  readonly view: Pick<GuestShareView, "status" | "linkOpen">;
  readonly size?: number;
  /** For a selected row, whose surface the guest color doesn't suit. */
  readonly tintColorClassName?: string | undefined;
}) {
  const { status, linkOpen } = props.view;
  const icon = {
    size: props.size ?? 11,
    tintColorClassName:
      props.tintColorClassName ??
      (QUIET.has(status) ? "accent-foreground-muted" : "accent-adaptive-fuchsia-600-300"),
    type: "monochrome",
  } as const;
  return (
    <View
      className="shrink-0 flex-row items-center gap-0.5"
      importantForAccessibility="no-hide-descendants"
    >
      {status === "joined" || status === "ended" ? <SymbolView name="person" {...icon} /> : null}
      {status === "closed" ? <SymbolView name="link.broken" {...icon} /> : null}
      {linkOpen ? <SymbolView name="link" {...icon} /> : null}
    </View>
  );
}

/** Marks a shared thread in a list. `named` also writes the guest's name, where there is room. */
export function GuestShareSign(props: {
  readonly view: GuestShareView;
  readonly named?: boolean;
  readonly tintColorClassName?: string | undefined;
  readonly textClassName?: string | undefined;
}) {
  const { view } = props;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      <GuestShareIcons view={view} tintColorClassName={props.tintColorClassName} />
      {props.named && view.guestName !== null ? (
        <Text
          className={cn(
            "max-w-24 text-xs",
            props.textClassName ??
              (QUIET.has(view.status) ? "text-foreground-muted" : "text-adaptive-fuchsia-600-300"),
          )}
          numberOfLines={1}
        >
          {view.guestName}
        </Text>
      ) : null}
    </View>
  );
}

export const GUEST_SHARES_INSIDE_LABELS = {
  joined: msg("A guest is in a thread here"),
  open: msg("A thread here has an open guest link"),
};

/** What a folded section says of the shares inside it. */
export function useGuestSharesInside(threads: ReadonlyArray<GuestThread>) {
  const inside = guestSharesInside(threads);
  return useSyncExternalStore(inside.subscribe, inside.getSnapshot, inside.getSnapshot);
}
