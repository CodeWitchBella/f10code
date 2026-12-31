import * as Context from "effect/Context";

/**
 * Whether this server may run an agent, terminal or script for a thread on the host. It never may:
 * agents run only in VMs. Upstream's host code stays in the tree behind this, and its tests turn it
 * on through `ServerSettings.layerTest`. Never provide it from a flag, setting or environment
 * variable. Services read it once, when they are built.
 */
export class HostThreads extends Context.Reference<boolean>("t3/HostThreads", {
  defaultValue: () => false,
}) {}

/** Why a host thread can't run, create, fork, import or schedule anything. */
export const HOST_THREADS_REFUSED =
  "F10 Code runs agents only in VMs, and this thread is not a VM thread. You can still read it. Start a new thread to continue its work.";

/** A review guide's agent reads the checkout with tools on the host. */
export const REVIEW_GUIDES_REFUSED =
  "Review guides are off: they ran an agent outside a VM. They come back once they run in one.";

/** Ends a sentence about the project's `worktreeLayout` command. */
export const LAYOUT_COMMANDS_REFUSED =
  "which F10 Code no longer runs: project commands run only in VMs.";

/** Why a folder that a `worktreeLayout` command laid out stays on disk. */
export const LAID_OUT_FOLDER_KEPT =
  "the project's own worktree layout command manages this folder, and F10 Code no longer runs project commands on this computer. To remove it yourself, run the project's worktreeLayout remove command from its t3.json if it has one, delete the folder, then run git worktree prune in each of the project's repositories";

/** The package's own scripts would run on this computer. */
export const HOST_INSTALLS_REFUSED =
  "F10 Code runs agents only in VMs, so it installs none from the ACP Registry on this computer.";
