import {
  type AgentsUnavailable,
  agentsUnavailableText,
  resolveAgentsUnavailable,
} from "@t3tools/client-runtime/agents-unavailable";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { Icon } from "./Icon.tsx";
import { useTheme } from "./theme.ts";

/** apps/mobile's AgentsUnavailableNotice: why the environment can't run agents, and the fix. */
export function AgentsUnavailableNotice(props: { readonly state: AgentsUnavailable }) {
  const theme = useTheme();
  return (
    <View
      layout={{ flexDirection: "row", gap: 12, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {props.state.title}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {agentsUnavailableText(props.state)}
        </Text>
      </View>
    </View>
  );
}

/** The state as lines of an environment's row. */
export function AgentsUnavailableRowText(props: {
  readonly config: Parameters<typeof resolveAgentsUnavailable>[0];
  readonly label: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const state = resolveAgentsUnavailable(props.config, props.label, m);
  if (state === null) return null;
  return (
    <>
      <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
        {state.title}
      </Text>
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {agentsUnavailableText(state)}
      </Text>
    </>
  );
}
