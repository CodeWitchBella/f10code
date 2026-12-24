import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { SettingsPage } from "./controls.tsx";

function UnavailablePage(props: { readonly detail: string }) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <SettingsPage>
      <View layout={{ alignItems: "center", gap: 6, paddingTop: 48 }}>
        <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
          {m(msg("Not available in F10 Code"))}
        </Text>
        <Text fontSize={15} color={theme.secondary} numberOfLines={0} textAlign="center">
          {props.detail}
        </Text>
      </View>
    </SettingsPage>
  );
}

export function AccountScreen() {
  const m = useMessages();
  return (
    <UnavailablePage
      detail={m(msg("F10 Code has no accounts. Pair this device with a server instead."))}
    />
  );
}

export function NotificationsScreen() {
  const m = useMessages();
  return (
    <UnavailablePage
      detail={m(
        msg(
          "Push notifications, Live Activities, and the agent activity widget need a hosted service that F10 Code does not have.",
        ),
      )}
    />
  );
}
