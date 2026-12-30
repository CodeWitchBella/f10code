import {
  type VmReachChoice,
  vmReachChoices,
  vmReachLabel,
} from "@t3tools/client-runtime/vm-access";
import type { VmDownloadAccess } from "@t3tools/contracts/vm";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

/** What a host on a VM allowlist takes: all requests, or only downloads, and as which registry. */
export function VmReachMenu({
  entry,
  download,
  disabled = false,
  field = false,
  onPick,
}: {
  readonly entry: string;
  /** Undefined for all requests. */
  readonly download: VmDownloadAccess | undefined;
  readonly disabled?: boolean;
  /** Looks like the fields beside it, for a form rather than a listed host. */
  readonly field?: boolean;
  readonly onPick: (next: "all" | VmDownloadAccess) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = vmReachLabel(download, m);
  const { reach, options } = vmReachChoices(entry, download, m);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size={field ? "sm" : "xs"}
            variant={field ? "outline" : "ghost-muted"}
            disabled={disabled}
            aria-label={gt`What ${{ host: entry }} takes: ${{ choice: label }}`}
          />
        }
      >
        {label}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup
        align={field ? "start" : "end"}
        className="w-80 max-w-[calc(100vw-2rem)]"
        // Or a phone's composer collapses under it, and the access menu closes with it.
        {...composerFloatingLayerProps}
      >
        {/* Open after a pick: download only brings its own choices. */}
        <MenuRadioGroup value={reach.find(({ on }) => on)?.id}>
          {reach.map((choice) => (
            <MenuRadioItem
              key={choice.id}
              value={choice.id}
              closeOnClick={false}
              onClick={() => {
                if (!choice.on) onPick(choice.next);
              }}
            >
              <ChoiceText choice={choice} />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {options.length === 0 ? null : <MenuSeparator />}
        {options.map((choice) => (
          <MenuCheckboxItem
            key={choice.id}
            checked={choice.on}
            closeOnClick={false}
            onCheckedChange={() => onPick(choice.next)}
          >
            <ChoiceText choice={choice} />
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function ChoiceText({ choice }: { readonly choice: VmReachChoice }) {
  return (
    <span className="flex flex-col py-0.5">
      <span>{choice.label}</span>
      <span className="text-muted-foreground text-xs leading-4">{choice.detail}</span>
    </span>
  );
}
