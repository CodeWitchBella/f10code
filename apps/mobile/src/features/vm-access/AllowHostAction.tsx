import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { allowlistCandidateHost } from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { vmHostTurnedOff } from "@t3tools/shared/vmAccess";
import { T, useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";

/**
 * Opens the thread's access at a blocked host. Web sends a host the project never allowed to the
 * project's settings; this app has none for VMs, so it is always allowed for this thread.
 */
export function AllowHostAction(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly hostname: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const host = allowlistCandidateHost(props.hostname);
  if (host === null) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Allow ${{ host }} in this thread's VM access`}
      className="justify-center rounded-lg px-2 active:opacity-60"
      hitSlop={8}
      style={{ minHeight: 32 }}
      onPress={() => {
        const { environmentId, threadId } = props;
        const thread = appAtomRegistry.get(
          environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)),
        )?.projection.thread;
        const settings = appAtomRegistry.get(
          serverEnvironment.configValueAtom(environmentId),
        )?.settings;
        const turnedOff =
          thread === undefined || settings === undefined
            ? null
            : vmHostTurnedOff(settings, thread.projectId, thread, host);
        navigation.navigate("ThreadVmAccess", {
          environmentId,
          threadId,
          findHost: turnedOff ?? host,
        });
      }}
    >
      <Text className="text-sm font-t3-medium text-primary-text">
        <T>Allow host</T>
      </Text>
    </Pressable>
  );
}
