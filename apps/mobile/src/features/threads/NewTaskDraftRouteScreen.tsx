import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useProjects } from "../../state/entities";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadScreenFallback } from "./ThreadScreenHost";
import { useEnvironmentProjectsLoading } from "./use-environment-projects-loading";

import { NewTaskDraftScreen } from "./NewTaskDraftScreen";
import type { NewTaskDraftRouteParams } from "./thread-route-state";

export type { NewTaskDraftRouteParams } from "./thread-route-state";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export function NewTaskDraftRouteScreen({ route }: StaticScreenProps<NewTaskDraftRouteParams>) {
  const params = route.params ?? {};
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const environmentId = first(params.environmentId);
  const projectId = first(params.projectId);
  const { branch } = params;
  const cloning = first(params.cloning) === "1";
  const incomingShareId = first(params.incomingShareId);
  const projects = useProjects();
  const environmentLoading = useEnvironmentProjectsLoading(
    incomingShareId && environmentId ? EnvironmentId.make(environmentId) : null,
  );
  // Other environments can load first; the draft would fall back to one of their projects.
  const waitingForShareProject = Boolean(
    incomingShareId &&
    environmentId &&
    projectId &&
    environmentLoading &&
    !projects.some(
      (project) => project.environmentId === environmentId && project.id === projectId,
    ),
  );
  if (waitingForShareProject) {
    return (
      <ThreadScreenFallback header={<AppBar title={gt`New thread`} onBack={goBack} />}>
        <View className="flex-1 items-center justify-center bg-screen">
          <Text className="text-foreground">{gt`Connecting to environment`}</Text>
        </View>
      </ThreadScreenFallback>
    );
  }
  return (
    <NewTaskDraftScreen
      // The draft screen applies this again whenever its identity changes, so it is built from
      // fields the compiler can memoize it on.
      initialProjectRef={{ environmentId, projectId, branch, cloning }}
      incomingShareId={incomingShareId}
      draftId={first(params.draftId)}
      group={params.group}
    />
  );
}
