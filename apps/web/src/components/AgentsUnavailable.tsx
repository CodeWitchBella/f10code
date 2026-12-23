import {
  type AgentsUnavailable,
  resolveAgentsUnavailable,
} from "@t3tools/client-runtime/agents-unavailable";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import type { EnvironmentPresentation } from "../state/environments";
import { usePrimaryEnvironmentId } from "../state/environments";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { CommandBlock } from "./CommandBlock";
import { hostCommandMachine } from "./HostFolderAccessDialog";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";

export function agentsUnavailableBannerItem(state: AgentsUnavailable): ComposerBannerStackItem {
  return {
    id: "agents-unavailable",
    variant: "warning",
    group: "environment",
    icon: <CircleAlertIcon />,
    title: state.title,
    description: state.reason,
    // The description is cut to one line, and the fix is the part to act on.
    children:
      state.fix === null && state.command === null ? null : (
        <div className="flex flex-col gap-1.5 ps-7 pe-2 pb-1 text-muted-foreground">
          {state.fix === null ? null : <p>{state.fix}</p>}
          {state.command === null ? null : <CommandBlock command={state.command} wrap />}
        </div>
      ),
  };
}

/** Why the environment can't run agents, or null when it can. */
function useAgentsUnavailable(environment: EnvironmentPresentation): AgentsUnavailable | null {
  const m = useMessages();
  const primaryEnvironmentId: EnvironmentId | null = usePrimaryEnvironmentId();
  return resolveAgentsUnavailable(
    environment.serverConfig,
    hostCommandMachine(environment, primaryEnvironmentId),
    m,
  );
}

export function AgentsUnavailableAlert({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const state = useAgentsUnavailable(environment);
  if (state === null) return null;
  return (
    <Alert variant="warning" className="mt-6">
      <CircleAlertIcon aria-hidden />
      <AlertTitle>{state.title}</AlertTitle>
      <AlertDescription>
        <p>{state.reason}</p>
        {state.fix === null ? null : <p>{state.fix}</p>}
        {state.command === null ? null : <CommandBlock command={state.command} wrap />}
      </AlertDescription>
    </Alert>
  );
}

/** The state as lines of an environment's row. */
export function AgentsUnavailableNote({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const state = useAgentsUnavailable(environment);
  if (state === null) return null;
  return (
    <div className="mt-1 max-w-2xl space-y-1 text-xs text-muted-foreground">
      <p className="text-warning-foreground">{state.title}</p>
      <p>
        {state.reason}
        {state.fix === null ? null : ` ${state.fix}`}
      </p>
      {state.command === null ? null : <CommandBlock command={state.command} wrap />}
    </div>
  );
}
