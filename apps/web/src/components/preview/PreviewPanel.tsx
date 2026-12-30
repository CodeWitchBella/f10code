import { HTTP_UNAVAILABLE_MESSAGE } from "@t3tools/client-runtime/rpc";
import { useGT, useMessages } from "gt-react";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { UNSTARTED_THREAD_BROWSER_REASON, usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpUnavailable, useEnvironmentScope } from "~/state/session";
import { useIsUnstartedThread, useIsVmThread } from "~/state/vmThread";

import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell";
import { PreviewView } from "./PreviewView";

interface Props {
  mode: PreviewPanelMode;
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}

export function PreviewPanel({
  mode,
  threadRef,
  tabId,
  configuredUrls,
  visible,
  onSendAnnotation,
}: Props) {
  const available = usePreviewAvailable(threadRef);
  const vmThread = useIsVmThread(threadRef);
  const unstarted = useIsUnstartedThread(threadRef);
  const httpUnavailable = useEnvironmentHttpUnavailable(threadRef.environmentId);
  const gt = useGT();
  const m = useMessages();
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  if (!canOperatePreview || !available) {
    return (
      <PreviewPanelShell mode={mode}>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-sm text-sm text-muted-foreground">
            {httpUnavailable
              ? m(HTTP_UNAVAILABLE_MESSAGE)
              : canOperatePreview
                ? vmThread
                  ? gt`The server this thread runs on can't open a VM's servers in the browser panel.`
                  : unstarted
                    ? m(UNSTARTED_THREAD_BROWSER_REASON)
                    : gt`Preview is only available in the T3 Code desktop app.`
                : gt`Pair this client again with preview access to control browser previews.`}
          </p>
        </div>
      </PreviewPanelShell>
    );
  }

  return (
    <PreviewPanelShell mode={mode}>
      <PreviewView
        threadRef={threadRef}
        {...(tabId !== undefined ? { tabId } : {})}
        configuredUrls={configuredUrls}
        visible={visible}
        {...(onSendAnnotation ? { onSendAnnotation } : {})}
      />
    </PreviewPanelShell>
  );
}
