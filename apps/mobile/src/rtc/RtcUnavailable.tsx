import {
  connectionHttpUnavailable,
  connectionRtcLimited,
} from "@t3tools/client-runtime/connection";
import { HTTP_UNAVAILABLE_MESSAGE } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { usePreparedConnection } from "../state/session";

/**
 * True on an RTC route, or one still without HTTP: the device hub, the localhost tunnel and MCP
 * apps don't run over it on mobile.
 */
export function useConnectionRtcLimited(environmentId: EnvironmentId | null): boolean {
  return connectionRtcLimited(usePreparedConnection(environmentId));
}

/** True on a route that carries no HTTP, and so no stream of the server's browser. */
export function useConnectionHttpUnavailable(environmentId: EnvironmentId | null): boolean {
  return connectionHttpUnavailable(usePreparedConnection(environmentId));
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
