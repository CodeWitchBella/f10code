import * as Dialog from "../../components/ui/Dialog";
import { useGT } from "gt-react-native";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { ThreadHeader } from "./ThreadHeader";

/** The first message starts the VM the thread works in; until then it has no files and no Git. */
export function DraftThreadHeader(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject;
}) {
  const gt = useGT();
  const requiresThread = () =>
    Dialog.alert(gt`Available after the first message`, gt`This action needs a saved thread.`);
  return (
    <ThreadHeader
      draft
      title={gt`New thread`}
      subtitle=""
      hasThreadCwd={false}
      cwd={null}
      inspectorMode={null}
      onOpenFilesInspector={requiresThread}
      gitControls={{
        environmentId: props.thread.environmentId,
        threadId: props.thread.id,
        hasThread: false,
        offersGit: false,
        tracksRepositories: (props.project.trackedFolders?.length ?? 0) > 0,
        currentBranch: props.thread.branch,
        gitStatus: null,
        gitOperationLabel: null,
        canOpenTerminal: false,
        canOperateTerminal: false,
        canOpenFiles: false,
        projectScripts: [],
        terminalSessions: [],
        onOpenGitInspector: requiresThread,
        onOpenTerminal: requiresThread,
        onOpenNewTerminal: requiresThread,
        onRunProjectScript: async () => {
          requiresThread();
        },
        onPull: async () => {},
        onRunAction: async () => null,
      }}
    />
  );
}
