import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ComponentProps } from "react";

import { ContentThreadContext, HostFilesContext, useHostFiles } from "../../state/vmThread";
import ChatMarkdown from "../ChatMarkdown";

/** What a run's agent wrote. Text that names no thread can hold what any of the run's agents wrote. */
export function WorkflowMarkdown({
  thread,
  ...props
}: Omit<ComponentProps<typeof ChatMarkdown>, "cwd" | "threadRef"> & {
  readonly thread: ScopedThreadRef | null;
}) {
  const hostFiles = useHostFiles(thread);
  return (
    <HostFilesContext value={thread !== null && hostFiles}>
      <ContentThreadContext value={thread}>
        <ChatMarkdown {...props} cwd={undefined} />
      </ContentThreadContext>
    </HostFilesContext>
  );
}
