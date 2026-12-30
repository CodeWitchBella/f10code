import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nativeDeviceLoopbackAddress } from "@t3tools/shared/hostClassification";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";

/** Whether the thread works on its server's computer. One that can't be read counts as a VM's. */
export function readRunsOnHost(threadRef: ScopedThreadRef): boolean {
  const thread =
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef)) ??
    appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef))?.projection.thread;
  return thread !== undefined && thread.isolation !== "vm";
}

export function alertGuestLoopback(address: string): void {
  alert(
    m(msg("Could not open link")),
    m(msg`${{ address }} is inside this thread's VM, and can't be opened from here yet.`),
  );
}

/**
 * Stops a link that a VM thread wrote to a loopback address: its guest means its own ports, and
 * this device would open its own. Returns true, and says so, when it stopped one. Images are not
 * covered: the native Markdown view loads them itself, so that takes a change there.
 */
export function stopGuestLoopback(url: string, threadRef: ScopedThreadRef): boolean {
  const address = readRunsOnHost(threadRef) ? null : nativeDeviceLoopbackAddress(url);
  if (address === null) return false;
  alertGuestLoopback(address);
  return true;
}
