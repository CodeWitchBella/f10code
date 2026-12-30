import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { FILL_PREVIEW_VIEWPORT, type DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { nativeDeviceLoopbackAddress } from "@t3tools/shared/hostClassification";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useMessages } from "gt-react-native";
import { useRef } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentServerConfig } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { useIsVmThread } from "../../state/threadFiles";
import { useAtomCommand } from "../../state/use-atom-command";
import { previewUrlOrNull } from "./browserTabs";

const NO_SERVERS: ReadonlyArray<DiscoveredLocalServer> = [];

/** Whether the environment's own browser opens the servers in this thread's VM. */
export function useVmBrowserSupported(threadRef: ScopedThreadRef | null): boolean {
  const inVm = useIsVmThread(threadRef);
  const config = useEnvironmentServerConfig(threadRef?.environmentId ?? null);
  return inVm && config?.environment.capabilities.vmServerPreviews === true;
}

/** The servers that run in the VM of a thread with a VM browser; asking never wakes it. */
export function useVmServers(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<DiscoveredLocalServer> {
  const query = useEnvironmentQuery(
    threadRef !== null
      ? previewEnvironment.discoveredServers({
          environmentId: threadRef.environmentId,
          input: { vmThreadId: threadRef.threadId },
        })
      : null,
  );
  return query.data?.servers ?? NO_SERVERS;
}

/** Opens an address in a new tab of the VM's browser, on the server. Null when it said why not. */
export function useOpenVmTab() {
  const m = useMessages();
  const open = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  return async (threadRef: ScopedThreadRef, url: string): Promise<string | null> => {
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url,
        runtime: "server",
        viewport: FILL_PREVIEW_VIEWPORT,
      },
    });
    if (result._tag === "Success") return result.value.tabId;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not open this address")),
        error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      );
    }
    return null;
  };
}

/**
 * Opens a link to a server in the thread's VM in the VM's browser. False for any other link, and
 * where that browser isn't available, so the caller still has to stop it.
 */
export function useOpenVmLink(threadRef: ScopedThreadRef | null): (href: string) => boolean {
  const navigation = useNavigation();
  const supported = useVmBrowserSupported(threadRef);
  const permitted = useCanOpenVmTabs(threadRef);
  const openTab = useOpenVmTab();
  const opening = useRef(false);
  return (href) => {
    if (threadRef === null || !supported || !permitted) return false;
    if (nativeDeviceLoopbackAddress(href) === null) return false;
    const url = previewUrlOrNull(href.startsWith("//") ? `http:${href}` : href);
    if (url === null) return false;
    // A second tap on the link is the first one's.
    if (opening.current) return true;
    opening.current = true;
    void openTab(threadRef, url)
      .then((tabId) => {
        if (tabId !== null && navigation.isFocused()) {
          navigation.navigate("ThreadBrowserPreview", { ...threadRef, tabId });
        }
      })
      .finally(() => {
        opening.current = false;
      });
    return true;
  };
}

export function useCanOpenVmTabs(threadRef: ScopedThreadRef | null): boolean {
  return useAtomValue(previewEnvironment.open.permissionAtom(threadRef?.environmentId ?? null));
}
