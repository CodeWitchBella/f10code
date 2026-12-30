import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  allowlistCandidateHost,
  vmAllowHostQuestion,
  vmViewReach,
} from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2NetworkBlocked } from "@t3tools/contracts/orchestrationV2";
import { vmHostTurnedOff } from "@t3tools/shared/vmAccess";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, type PressableProps } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useVmAccess } from "./useVmAccess";

interface HostActionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly host: string;
}

/** Allows the host that a turn's notice says was refused. */
export function NetworkBlockedAction({
  environmentId,
  threadId,
  blocked,
}: Omit<HostActionProps, "host"> & { readonly blocked: OrchestrationV2NetworkBlocked }) {
  const host = allowlistCandidateHost(blocked.hostname);
  if (host === null) return null;
  const props = { environmentId, threadId, host };
  return blocked.reason === "download-only" ? (
    <AllowAllRequestsAction {...props} />
  ) : (
    <AllowHostAction {...props} />
  );
}

/** Lets this thread do more than download from the host. */
function AllowAllRequestsAction(props: HostActionProps) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId, host } = props;
  const { savedView, canManage, change, saving } = useVmAccess({
    kind: "thread",
    environmentId,
    threadId,
  });
  if (savedView === null) return null;
  const reach = vmViewReach(savedView, host);
  if (reach === "all") {
    return (
      <Text className="px-2 text-sm text-foreground-muted">
        <T>All requests allowed</T>
      </Text>
    );
  }
  if (!canManage) return null;
  if (reach === "blocked") return <AllowHostAction {...props} />;
  return (
    <ActionButton
      label={gt`Allow all requests`}
      accessibilityLabel={gt`Allow all requests to ${{ host }} in this thread`}
      disabled={saving}
      onPress={() => {
        const question = vmAllowHostQuestion(host, m);
        void Dialog.confirm({
          title: question.title,
          message: question.message,
          confirmText: gt`Allow all requests`,
          afterTaps: true,
          onConfirm: () => void change(question.change),
        });
      }}
    />
  );
}

function ActionButton({
  label,
  ...props
}: { readonly label: string } & Pick<
  PressableProps,
  "accessibilityLabel" | "disabled" | "onPress"
>) {
  return (
    <Pressable
      accessibilityRole="button"
      className="justify-center rounded-lg px-2 active:opacity-60"
      hitSlop={8}
      style={{ minHeight: 32 }}
      {...props}
    >
      <Text className="text-sm font-t3-medium text-primary-text">{label}</Text>
    </Pressable>
  );
}

/**
 * Opens the thread's access at a blocked host. Web sends a host the project never allowed to the
 * project's settings; this app has none for VMs, so it is always allowed for this thread.
 */
function AllowHostAction(props: HostActionProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { host } = props;
  return (
    <ActionButton
      label={gt`Allow host`}
      accessibilityLabel={gt`Allow ${{ host }} in this thread's VM access`}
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
    />
  );
}
