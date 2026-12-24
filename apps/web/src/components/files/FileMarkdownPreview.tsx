import { type ScopedThreadRef, VM_WORKSPACE_PATH, vmWorkspaceThreadId } from "@t3tools/contracts";

import ChatMarkdown from "~/components/ChatMarkdown";
import { HostFilesContext } from "~/state/vmThread";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";

/** The folder a file's links resolve in: a VM's file RPC key stands for its guest workspace. */
export function fileMarkdownRoot(cwd: string): string {
  return vmWorkspaceThreadId(cwd) === undefined ? cwd : VM_WORKSPACE_PATH;
}

/** The folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly className?: string;
  readonly extensions?: MarkdownExtensions | undefined;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const cwd = fileMarkdownRoot(props.cwd);

  // The panel read this file from `cwd`, so that says whose files its links name.
  return (
    <HostFilesContext value={vmWorkspaceThreadId(props.cwd) === undefined}>
      <ChatMarkdown
        text={maskMarkdownFrontmatter(props.text)}
        cwd={cwd}
        imageBaseDir={fileMarkdownBaseDir(cwd, props.relativePath)}
        threadRef={props.threadRef}
        workspaceMutationId={props.workspaceMutationId}
        className={props.className ?? "mx-auto max-w-4xl px-6 py-5"}
        {...(props.extensions ? { extensions: props.extensions } : {})}
        onTaskListChange={props.onTaskListChange}
      />
    </HostFilesContext>
  );
}
