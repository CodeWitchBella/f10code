import type { LucideIcon } from "lucide-react";

/** A workspace picker row. Its note shows inline so touch screens see it too. */
export function WorkspaceItemContent({
  icon: Icon,
  label,
  note,
}: {
  icon: LucideIcon;
  label: string;
  note: string | null;
}) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <Icon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span className="min-w-0 truncate">{label}</span>
        {note ? <span className="min-w-0 text-xs text-muted-foreground">{note}</span> : null}
      </span>
    </span>
  );
}
