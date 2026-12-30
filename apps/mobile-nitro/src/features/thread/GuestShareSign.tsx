import { type GuestShareView, guestShareLabel } from "@t3tools/client-runtime/state/guest-share";
import { Text, View } from "nitro-ui-renderer";

import type { MessageResolver } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import type { Theme } from "../../ui/theme.ts";

const ICONS_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 2 } as const;
const SIGN_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const NAME_LAYOUT = { maxWidth: 96 } as const;

type ShownShare = Pick<GuestShareView, "status" | "linkOpen">;

/** Muted once nobody can use the share any more, else the guests' color. */
export const guestShareColor = ({ status }: ShownShare, theme: Theme) =>
  status === "ended" || status === "closed" ? theme.muted : theme.request;

/** A chain for a link someone can still join by, a person for a guest who is in, or both. */
export function GuestShareIcons(props: {
  readonly view: ShownShare;
  readonly color: string;
  readonly size?: number;
  readonly opacity?: number;
}) {
  const { status, linkOpen } = props.view;
  const icon = { size: props.size ?? 11, color: props.color, opacity: props.opacity };
  return (
    <View layout={ICONS_LAYOUT}>
      {status === "joined" || status === "ended" ? <Icon name="person" {...icon} /> : null}
      {status === "closed" ? <Icon name="link.broken" {...icon} /> : null}
      {linkOpen ? <Icon name="link" {...icon} /> : null}
    </View>
  );
}

/**
 * Marks a shared thread in a list. `named` also writes the guest's name, where there is room. A
 * screen reader reads the state from the sign itself, which a tap goes through like the row.
 */
export function GuestShareSign(props: {
  readonly view: GuestShareView;
  readonly named?: boolean;
  readonly color: string;
  readonly opacity?: number;
  readonly resolve: MessageResolver;
  /** Null where the row takes every tap itself. */
  readonly onPress: (() => void) | null;
}) {
  const { view, color, onPress } = props;
  return (
    <View layout={SIGN_LAYOUT}>
      <GuestShareIcons view={view} color={color} opacity={props.opacity} />
      {props.named === true && view.guestName !== null ? (
        <Text
          fontSize={12}
          color={color}
          numberOfLines={1}
          layout={NAME_LAYOUT}
          style={{ opacity: props.opacity ?? 1 }}
        >
          {view.guestName}
        </Text>
      ) : null}
      {onPress === null ? null : (
        <MenuOverlay
          items={[]}
          onSelect={() => {}}
          onPress={onPress}
          accessibilityTitle={props.resolve(guestShareLabel(view))}
        />
      )}
    </View>
  );
}
