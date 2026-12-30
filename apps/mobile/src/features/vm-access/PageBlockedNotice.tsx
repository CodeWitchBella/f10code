import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { vmPageBlockedNotice, vmPageStillBlocked } from "@t3tools/client-runtime/vm-access";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VmAccessChange, VmPageBlockedHost, VmState } from "@t3tools/contracts/vm";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useVmAccess } from "./useVmAccess";

/**
 * One line next to a VM thread's page: the download-only hosts it was refused. Tapping it says why
 * and lets the user allow them. Goes in the layout beside the page, never over it.
 */
export function PageBlockedNotice({
  threadRef,
  blockedHosts,
  onAllowed,
  onDismiss,
  className,
}: {
  /** The thread that the page is from: its access decides. */
  readonly threadRef: ScopedThreadRef;
  readonly blockedHosts: ReadonlyArray<VmPageBlockedHost>;
  /** Loads the page again. */
  readonly onAllowed: () => void;
  readonly onDismiss?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { savedView, canManage, change, saving } = useVmAccess({ kind: "thread", ...threadRef });
  const { title, detail, allow } = vmPageBlockedNotice(blockedHosts, canManage, m);
  const blocked = savedView === null ? null : vmPageStillBlocked(savedView, blockedHosts);
  const [wasBlocked, setWasBlocked] = useState(false);
  if (blocked === true && !wasBlocked) setWasBlocked(true);
  const allowing = useRef(false);
  const allowedElsewhere = useEffectEvent(() => {
    if (!allowing.current) onAllowed();
  });
  const lifted = wasBlocked && blocked === false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the page's document when another client or the access screen allows its hosts
  useEffect(() => {
    if (lifted) allowedElsewhere();
  }, [lifted]);
  const allowAll = async (hosts: VmAccessChange) => {
    allowing.current = true;
    // Also after this notice is gone, which can be before the answer.
    if (await change(hosts)) onAllowed();
    allowing.current = false;
  };
  return (
    <View className={cn("min-h-8 flex-row items-center gap-1", className)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityHint={detail}
        disabled={saving}
        hitSlop={8}
        className="min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-60"
        onPress={() => {
          if (allow === null) Dialog.alert(title, detail);
          else {
            void Dialog.confirm({
              title: allow.title,
              message: allow.message,
              confirmText: gt`Allow all requests`,
              afterTaps: true,
              onConfirm: () => void allowAll(allow.change),
            });
          }
        }}
      >
        <SymbolView name="eye.slash" size={13} tintColorClassName="accent-icon-muted" />
        <Text numberOfLines={1} textRole="footnote" className="shrink text-foreground-muted">
          {title}
        </Text>
        <Text textRole="footnote" className="shrink-0 font-t3-medium text-primary-text">
          {allow === null ? (
            <T context="button, says why a page could not load something">Why?</T>
          ) : (
            <T context="button, opens the question whether to allow a host">Allow…</T>
          )}
        </Text>
      </Pressable>
      {onDismiss === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss message`}
          onPress={onDismiss}
          hitSlop={10}
          className="size-8 items-center justify-center active:opacity-60"
        >
          <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
        </Pressable>
      )}
    </View>
  );
}

const NONE: ReadonlyArray<VmPageBlockedHost> = [];

const selectBlocked = (state: AsyncResult.AsyncResult<VmState, unknown>) =>
  AsyncResult.getOrElse(state, () => null)?.previewBlocked ?? NONE;

// Outside the component, so that a dismissed notice stays away when the browser opens again.
const dismissed = new Map<string, ReadonlySet<string>>();

/** Below a VM thread's browser: the hosts its pages were refused, until dismissed. */
export function PreviewBlockedNotice({
  threadRef,
  onAllowed,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onAllowed: () => void;
}) {
  const blocked = useAtomValue(
    orchestrationEnvironment.vmState({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
    selectBlocked,
  );
  const insets = useSafeAreaInsets();
  const key = scopedThreadKey(threadRef);
  const [, setDismissals] = useState(0);
  const gone = dismissed.get(key);
  if (blocked.every(({ hostname }) => gone?.has(hostname))) return null;
  return (
    <View className="border-t border-border" style={{ paddingBottom: insets.bottom }}>
      <PageBlockedNotice
        threadRef={threadRef}
        blockedHosts={blocked}
        onAllowed={onAllowed}
        onDismiss={() => {
          dismissed.set(
            key,
            new Set([...(gone ?? []), ...blocked.map(({ hostname }) => hostname)]),
          );
          setDismissals((count) => count + 1);
        }}
        className="px-4 py-1"
      />
    </View>
  );
}
