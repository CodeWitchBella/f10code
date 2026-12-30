import { useState } from "react";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { normalizeIntervalSeconds } from "./SettingsPanels.logic";

/** A whole-number setting that saves when committed. */
export function IntegerSettingField({
  labels,
  value,
  min,
  max,
  step,
  onCommit,
}: {
  labels: { readonly decrease: string; readonly input: string; readonly increase: string };
  value: number;
  min: number;
  max?: number;
  step: number;
  onCommit: (value: number, options: { onFailed: () => void }) => void;
}) {
  const [field, setField] = useState({
    saved: value,
    draft: value as number | null,
    committed: value,
    revision: 0,
  });
  if (field.saved !== value) {
    setField({ ...field, saved: value, draft: value, committed: value });
  }

  return (
    <NumberField
      value={field.draft}
      min={min}
      {...(max === undefined ? {} : { max })}
      step={step}
      size="sm"
      className="w-32"
      onValueChange={(draft) => setField((current) => ({ ...current, draft }))}
      onValueCommitted={(next) => {
        if (next === null) {
          setField((current) => ({ ...current, draft: current.saved }));
          return;
        }
        const committed = Math.min(max ?? Infinity, normalizeIntervalSeconds(next, min));
        if (committed === field.committed) {
          setField((current) => ({ ...current, draft: committed }));
          return;
        }
        const revision = field.revision + 1;
        setField((current) => ({ ...current, draft: committed, committed, revision }));
        onCommit(committed, {
          onFailed: () =>
            setField((current) =>
              current.revision !== revision
                ? current
                : {
                    ...current,
                    committed: current.saved,
                    draft: current.draft === committed ? current.saved : current.draft,
                  },
            ),
        });
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={labels.decrease} />
        <NumberFieldInput aria-label={labels.input} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={labels.increase} />
      </NumberFieldGroup>
    </NumberField>
  );
}
