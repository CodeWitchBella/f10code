import { T } from "gt-react";
import { BoxIcon } from "lucide-react";

/** The workspace picker's VM row. The reason shows inline so touch screens see it too. */
export function VmWorkspaceItemContent({ disabledReason }: { disabledReason: string | null }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <BoxIcon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span>
          <T>New VM</T>
        </span>
        {disabledReason ? (
          <span className="min-w-0 text-xs text-muted-foreground">{disabledReason}</span>
        ) : null}
      </span>
    </span>
  );
}
