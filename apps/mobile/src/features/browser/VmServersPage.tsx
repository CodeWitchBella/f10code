import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";

/** What the browser of a VM thread shows without a tab: the servers that run in its VM. */
export function VmServersPage(props: {
  readonly servers: ReadonlyArray<DiscoveredLocalServer>;
  readonly canOpen: boolean;
  /** The address that is being opened. */
  readonly opening: string | null;
  readonly onOpen: (url: string) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  if (props.servers.length === 0) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          variant="plain"
          title={gt`No servers found`}
          detail={gt`Servers that run in this thread's VM show up here. You can also enter an address, such as localhost:5173.`}
        />
      </View>
    );
  }
  return (
    <ScrollView
      className="flex-1"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 16 }}
    >
      <ListSection
        title={gt`Servers in this thread's VM`}
        footer={
          props.canOpen ? undefined : gt`This device can watch the browser, but not open pages.`
        }
      >
        {props.servers.map((server) => (
          <ListActionRow
            key={`${server.host}:${server.port}`}
            icon="globe"
            label={`localhost:${server.port}`}
            {...(server.processName ? { description: server.processName } : {})}
            disabled={!props.canOpen || props.opening !== null}
            loading={props.opening === server.url}
            onPress={() => props.onOpen(server.url)}
          />
        ))}
      </ListSection>
    </ScrollView>
  );
}

/** Covers the stream, which would only show the browser's own empty error page. */
export function VmPageFailed(props: {
  readonly url: string;
  readonly description: string;
  readonly onReload?: () => void;
}) {
  const gt = useGT();
  const url = URL.parse(props.url);
  const host = url?.host ?? props.url;
  const refused = props.description === "ERR_SOCKS_CONNECTION_FAILED";
  const local = url !== null && isLoopbackHost(url.hostname);
  return (
    <ScrollView
      className="absolute inset-0 bg-sheet"
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }}
    >
      <EmptyState
        variant="plain"
        title={gt`This site can't be reached`}
        detail={
          refused && local
            ? gt`No server answers at ${{ host }} in this thread's VM.`
            : refused
              ? gt`This browser opens only servers in the thread's VM, and hosts the thread may use, over HTTPS.`
              : `${host}: ${props.description}`
        }
        action={
          props.onReload ? (
            <Button
              label={gt({ context: "reload the page" })`Reload`}
              tone="secondary"
              onPress={props.onReload}
            />
          ) : undefined
        }
      />
    </ScrollView>
  );
}
