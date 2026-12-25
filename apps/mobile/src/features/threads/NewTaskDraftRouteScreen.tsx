import type { StaticScreenProps } from "@react-navigation/native";

import { NewTaskDraftScreen } from "./NewTaskDraftScreen";
import type { NewTaskDraftRouteParams } from "./thread-route-state";

export type { NewTaskDraftRouteParams } from "./thread-route-state";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export function NewTaskDraftRouteScreen({ route }: StaticScreenProps<NewTaskDraftRouteParams>) {
  const params = route.params ?? {};
  const environmentId = first(params.environmentId);
  const projectId = first(params.projectId);
  const { branch } = params;
  const cloning = first(params.cloning) === "1";
  return (
    <NewTaskDraftScreen
      // The draft screen applies this again whenever its identity changes, so it is built from
      // fields the compiler can memoize it on.
      initialProjectRef={{ environmentId, projectId, branch, cloning }}
      incomingShareId={first(params.incomingShareId)}
      draftId={first(params.draftId)}
    />
  );
}
