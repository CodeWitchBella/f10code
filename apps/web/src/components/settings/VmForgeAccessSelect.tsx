import type { VmForgeAccess } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const VM_FORGE_ACCESS_LABELS = {
  off: msg({ context: "no access" })`Off`,
  read: msg({ context: "verb, access level" })`Read`,
  "open-pull-requests": msg("Read + open PRs"),
} as const satisfies Record<VmForgeAccess, unknown>;

export function VmForgeAccessSelect({
  value,
  disabled,
  onChange,
}: {
  readonly value: VmForgeAccess;
  readonly disabled: boolean;
  readonly onChange: (next: VmForgeAccess) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => onChange(next as VmForgeAccess)}
    >
      <SelectTrigger size="sm" className="w-auto" aria-label={gt`Forge access`}>
        <SelectValue>{m(VM_FORGE_ACCESS_LABELS[value])}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {(Object.keys(VM_FORGE_ACCESS_LABELS) as ReadonlyArray<VmForgeAccess>).map((option) => (
          <SelectItem key={option} hideIndicator value={option}>
            {m(VM_FORGE_ACCESS_LABELS[option])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
