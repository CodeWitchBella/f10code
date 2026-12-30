import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { vmMentionNotice, vmReadingOf } from "@t3tools/client-runtime/vm-access";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { readThreadShell } from "../../state/entities";
import { useComposerDraft } from "../../state/use-composer-drafts";
import { useVmAccess, type VmAccessTarget } from "./useVmAccess";

/**
 * Says before a send that the agent of a VM can't read a thread the composer mentions, and lets the
 * user hand it over. A pasted link makes the same chip as a pick, so a mention alone gives nothing.
 */
export function VmMentionNotice(props: {
  readonly draftKey: string | null;
  readonly target: VmAccessTarget;
}) {
  const { text, context } = useComposerDraft(props.draftKey);
  const threads = (context?.records ?? []).filter(
    (record): record is ThreadContextRecord => record.kind === "thread" && "threadId" in record,
  );
  if (threads.length === 0) return null;
  const referenced = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  const mentioned = threads.filter((record) => referenced.has(record.contextId));
  return mentioned.length === 0 ? null : (
    <MentionNotice target={props.target} mentioned={mentioned} />
  );
}

function MentionNotice({
  target,
  mentioned,
}: {
  readonly target: VmAccessTarget;
  readonly mentioned: ReadonlyArray<ThreadContextRecord>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, canManage, change, saving } = useVmAccess(target);
  if (view === null) return null;
  const { environmentId } = target;
  const own =
    target.kind === "thread"
      ? readThreadShell(scopeThreadRef(environmentId, target.threadId))
      : null;
  const notice = vmMentionNotice(
    mentioned.map((record) => ({
      threadId: record.threadId,
      title: record.title,
      reading: vmReadingOf(
        view,
        { environmentId, own },
        record,
        readThreadShell(scopeThreadRef(record.environmentId, record.threadId)),
      ),
    })),
    canManage,
    m,
  );
  if (notice === null) return null;
  const { change: handOver } = notice;
  return (
    <View className="px-4 pb-3">
      <Notice
        icon="eye.slash"
        floating
        message={`${notice.title}. ${notice.detail}`}
        action={
          handOver === null ? null : (
            <Button
              label={gt({
                context: "button, lets the agent read the mentioned threads",
              })`Let it read`}
              size="compact"
              tone="text"
              disabled={saving}
              onPress={() => void change(handOver)}
            />
          )
        }
      />
    </View>
  );
}
