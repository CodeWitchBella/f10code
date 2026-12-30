import { useAtomValue } from "@effect/atom-react";
import {
  type AgentsUnavailable,
  agentsUnavailableText,
  resolveAgentsUnavailable,
} from "@t3tools/client-runtime/agents-unavailable";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";

import { useEnvironmentPresentation } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { AppText as Text } from "./ui/AppText";
import { Notice } from "./ui/Notice";

/** Why the environment can't run agents, or null when it can. */
export function useAgentsUnavailable(
  environmentId: EnvironmentId | null,
): AgentsUnavailable | null {
  const m = useMessages();
  const label = useEnvironmentPresentation(environmentId).presentation?.entry.target.label;
  return resolveAgentsUnavailable(
    useAtomValue(serverEnvironment.configValueAtom(environmentId)),
    label ?? "",
    m,
  );
}

export function AgentsUnavailableNotice(props: { readonly state: AgentsUnavailable }) {
  return (
    <Notice
      message={`${props.state.title}\n${agentsUnavailableText(props.state)}`}
      icon="exclamationmark.triangle"
      floating
    />
  );
}

/** The state as lines of an environment's row. */
export function AgentsUnavailableRowText(props: { readonly environmentId: EnvironmentId }) {
  const state = useAgentsUnavailable(props.environmentId);
  if (state === null) return null;
  return (
    <>
      <Text className="text-xs text-warning-foreground">{state.title}</Text>
      <Text className="text-xs text-foreground-muted" selectable>
        {agentsUnavailableText(state)}
      </Text>
    </>
  );
}
