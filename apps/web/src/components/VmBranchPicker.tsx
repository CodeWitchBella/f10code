import { trimAsciiWhitespace, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages, plural, part } from "gt-react";
import { ChevronDownIcon, GitBranchIcon } from "lucide-react";
import { useState } from "react";

import { usePaginatedBranches } from "../state/queries";
import { useEnvironmentQuerySelector } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import {
  type EnvMode,
  resolveBranchTriggerLabel,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
} from "./BranchToolbar.logic";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Button } from "./ui/button";
import { ComboboxTrigger } from "./ui/combobox";

const selectNothing = () => null;

/** Picks the branch a VM starts from or works on, from the ones the project's remote has. */
export function VmBranchPicker({
  environmentId,
  cwd,
  value,
  onValueChange,
  envMode,
  disabled = false,
  id,
}: {
  environmentId: EnvironmentId;
  cwd: string | null;
  value: string;
  onValueChange: (branch: string) => void;
  envMode: EnvMode;
  disabled?: boolean;
  id?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (disabled && open) {
    setOpen(false);
    setQuery("");
  }
  // Status events carry the refs revision, so a fetch while the menu is open reloads its branches.
  useEnvironmentQuerySelector(
    open && cwd !== null ? vcsEnvironment.status({ environmentId, input: { cwd } }) : null,
    selectNothing,
  );
  const refreshVmBranches = useAtomCommand(vcsEnvironment.refreshVmBranches, {
    reportFailure: false,
  });
  const branches = usePaginatedBranches(
    {
      environmentId,
      cwd: open ? cwd : null,
      query: sanitizeNewRefName(query),
      refKind: "vm",
    },
    messages,
  );
  const label = resolveBranchTriggerLabel(
    {
      activeWorktreePath: null,
      effectiveEnvMode: envMode,
      resolvedActiveBranch: value || null,
    },
    messages,
  );
  const branchByName = new Map(branches.refs.map((branch) => [branch.name, branch]));
  const items = [...branchByName.keys()];
  const normalizedQuery = trimAsciiWhitespace(query).toLowerCase();
  const filteredItems = items.filter((itemValue) =>
    shouldIncludeBranchPickerItem({
      itemValue,
      normalizedQuery,
      createBranchItemValue: null,
      checkoutPullRequestItemValue: null,
    }),
  );
  const hasNextPage = branches.data?.nextCursor != null;
  const shown = branches.refs.length;
  const total = branches.data?.totalCount ?? 0;
  const statusText =
    branches.error ??
    (hasNextPage
      ? gt`${plural(
          { total },
          {
            one: part`Showing ${{ shown }} of ${{ total }} branches`,
            other: part`Showing ${{ shown }} of ${{ total }} branches`,
          },
        )}`
      : null);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
    else if (cwd !== null) void refreshVmBranches({ environmentId, input: { cwd } });
  };
  return (
    <BranchPicker
      items={items}
      filteredItems={filteredItems}
      value={value || null}
      query={query}
      onQueryChange={setQuery}
      open={open}
      onOpenChange={handleOpenChange}
      onSelectItem={(name) => {
        onValueChange(name);
        handleOpenChange(false);
      }}
      hasNextPage={hasNextPage}
      isFetchingNextPage={branches.isFetchingNextPage}
      onLoadNext={branches.loadNext}
      statusText={statusText}
      isLoadingRefs={branches.isLoadingFirstPage}
      popupProps={{ align: "start", side: "bottom", className: "flex w-80 flex-col" }}
      renderItem={(name, index) => {
        const branch = branchByName.get(name);
        return branch ? (
          <BranchPickerRefItem
            branch={branch}
            projectCwd={cwd}
            index={index}
            onClick={() => {
              onValueChange(branch.name);
              handleOpenChange(false);
            }}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        id={id}
        disabled={disabled || !cwd}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between "
      >
        <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <MiddleTruncate value={label} className="flex-1 text-left" />
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
    </BranchPicker>
  );
}
