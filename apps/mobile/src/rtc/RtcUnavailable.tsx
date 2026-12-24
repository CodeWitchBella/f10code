import { connectionRtcLimited } from "@t3tools/client-runtime/connection";
import { HTTP_UNAVAILABLE_MESSAGE } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { usePreparedConnection } from "../state/session";

/**
 * True on an RTC route, or one still without HTTP: live previews (server browser, device hub,
 * localhost tunnel) and MCP apps don't run over it on mobile.
 */
export function useConnectionRtcLimited(environmentId: EnvironmentId | null): boolean {
  return connectionRtcLimited(usePreparedConnection(environmentId));
}

export function RtcUnavailableNotice() {
  const m = useMessages();
  return (
    <View className="flex-1 items-center justify-center p-4">
      <Text className="text-center text-sm text-foreground-muted">
        {m(HTTP_UNAVAILABLE_MESSAGE)}
      </Text>
    </View>
  );
}
