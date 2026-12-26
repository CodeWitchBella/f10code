import { VM_FORGE_ACCESS_LABELS, VM_FORGE_ACCESS_OPTIONS } from "@t3tools/client-runtime/vm-access";
import type { VmForgeAccess } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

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
        {VM_FORGE_ACCESS_OPTIONS.map((option) => (
          <SelectItem key={option} hideIndicator value={option}>
            {m(VM_FORGE_ACCESS_LABELS[option])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
