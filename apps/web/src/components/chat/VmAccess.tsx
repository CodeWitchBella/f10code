import { T } from "gt-react";
import { BoxIcon } from "lucide-react";
import { type ComponentProps, createContext, use } from "react";

import { ComposerSurface } from "./ComposerSurface";

// True when the composer's thread runs in a VM, or its draft starts one on send.
const VmComposerContext = createContext(false);

/** The composer's shell; the permission pickers inside it mark that their mode applies in a VM. */
export function VmComposerShell({
  vm,
  ...props
}: ComponentProps<typeof ComposerSurface.Shell> & { readonly vm: boolean }) {
  return (
    <VmComposerContext value={vm}>
      <ComposerSurface.Shell {...props} />
    </VmComposerContext>
  );
}

/** Follows a permission picker's mode label in a VM thread. */
export function VmAccessMark() {
  return use(VmComposerContext) ? (
    <>
      {" · "}
      <T context="virtual machine">VM</T>
    </>
  ) : null;
}

/** Closes the permissions menu in a VM thread, saying where its mode applies. */
export function VmAccessNote() {
  if (!use(VmComposerContext)) return null;
  return (
    <p
      data-vm-access-note
      className="flex items-start gap-1.5 border-border/70 border-t pt-1.5 text-muted-foreground text-xs leading-4"
    >
      <BoxIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
      <T>Applies inside this thread's VM, cut off from your files, logins, and network.</T>
    </p>
  );
}
