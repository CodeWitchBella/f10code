import { useGT } from "gt-react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "./components/SettingsScreen";

function UnavailableSettingsPage(props: { readonly title: string; readonly detail: string }) {
  const gt = useGT();
  return (
    <SettingsScreen title={props.title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
      >
        <EmptyState title={gt`Not available in F10 Code`} detail={props.detail} />
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsAuthRouteScreen() {
  const gt = useGT();
  return (
    <UnavailableSettingsPage
      title={gt`Account`}
      detail={gt`F10 Code has no accounts. Pair this device with a server instead.`}
    />
  );
}

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  return (
    <UnavailableSettingsPage
      title={gt`Notifications`}
      detail={gt`Push notifications, Live Activities, and the agent activity widget need a hosted service that F10 Code does not have.`}
    />
  );
}
