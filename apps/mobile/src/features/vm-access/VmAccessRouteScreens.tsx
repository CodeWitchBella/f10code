import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { vmAccessChanged } from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { type ReactNode } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { changeComposerDraftVmAccess } from "../../state/use-composer-drafts";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { useVmAccess, type VmAccessTarget } from "./useVmAccess";
import { LocalVmAccessList, VmAccessList } from "./VmAccessList";

function VmAccessScreen({
  saving = false,
  children,
}: {
  readonly saving?: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      <AppBar
        title={gt`VM access`}
        hideBottomBorder
        onBack={() => navigation.goBack()}
        trailing={
          saving ? (
            <Text
              accessibilityLiveRegion="polite"
              className="px-3 text-sm text-header-foreground/70"
            >
              <T>Saving…</T>
            </Text>
          ) : undefined
        }
      />
      <ScreenContent>{children}</ScreenContent>
    </View>
  );
}

function Unavailable() {
  return (
    <Text className="p-5 text-base text-foreground-muted">
      <T>This thread has no VM access to show.</T>
    </Text>
  );
}

/** A new thread's access. The draft keeps the choices until its launch takes them. */
export function NewTaskVmAccessRouteScreen() {
  const { draftKey, selectedProject, submitting, vmAccess } = useNewTaskFlow();
  return (
    <VmAccessScreen>
      {selectedProject === null || draftKey === null || submitting ? (
        <Unavailable />
      ) : (
        <LocalVmAccessList
          key={`${selectedProject.environmentId}:${selectedProject.id}`}
          target={{
            kind: "draft",
            environmentId: selectedProject.environmentId,
            projectId: selectedProject.id,
            change: vmAccess,
            onChange: (change) => changeComposerDraftVmAccess(draftKey, change),
          }}
        />
      )}
    </VmAccessScreen>
  );
}

export type ThreadVmAccessRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Opens the hosts at this one, for a blocked request. */
  readonly findHost?: string;
};

export function ThreadVmAccessRouteScreen({ route }: StaticScreenProps<ThreadVmAccessRouteParams>) {
  const { environmentId, threadId, findHost } = route.params;
  const thread = useQuietThreadStructure(scopeThreadRef(environmentId, threadId))?.projection
    .thread;
  if (thread?.isolation !== "vm") {
    return (
      <VmAccessScreen>
        <Unavailable />
      </VmAccessScreen>
    );
  }
  return (
    <ThreadVmAccess
      findHost={findHost}
      target={{
        kind: "thread",
        environmentId,
        threadId,
        projectId: thread.projectId,
        changed: vmAccessChanged(thread),
      }}
    />
  );
}

function ThreadVmAccess({
  target,
  findHost,
}: {
  readonly target: VmAccessTarget;
  readonly findHost: string | undefined;
}) {
  const access = useVmAccess(target);
  return (
    <VmAccessScreen saving={access.saving}>
      <VmAccessList target={target} access={access} findHost={findHost} />
    </VmAccessScreen>
  );
}
