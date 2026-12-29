import {
  suggestedVmDownload,
  validateVmAllowlistEntry,
  VM_CREDENTIAL_KIND_LABELS,
  vmCredentialKind,
  vmGivenCredentialDetail,
  vmReadingRows,
  vmRowReachChange,
  vmRowSwitchChange,
} from "@t3tools/client-runtime/vm-access";
import { vmTaskRaiseRows } from "@t3tools/client-runtime/vm-task-limit-request";
import type {
  VmAccessChange,
  VmAccessView,
  VmDownloadAccess,
  VmForgeAccess,
  VmRaisableTaskLimit,
} from "@t3tools/contracts";
import { vmHostChange } from "@t3tools/shared/vmAccess";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  FolderSearchIcon,
  GlobeIcon,
  KeyRoundIcon,
  ListChecksIcon,
  type LucideIcon,
  PlugIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, type Ref, useState } from "react";

import { cn } from "../../lib/utils";
import { useDestinationThreadShells, useProjects } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { VmForgeAccessSelect } from "../settings/VmForgeAccessSelect";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Switch } from "../ui/switch";
import { VmReachMenu } from "./VmReachMenu";
import { useVmAccess, type VmAccessTarget } from "./useVmAccess";

/** A list this long gets a search field; a shorter one is read at a glance. */
const SEARCH_FROM = 8;

type SectionId = "reading" | "network" | "credentials" | "mcp";

/**
 * What a VM thread, a draft or a scheduled task's threads may reach. Every row shows what is in
 * effect; one chosen here says so and leads back to the project's setting.
 */
export function VmAccessPanel({
  target,
  onOpenSettings,
  findHost,
  ref,
}: {
  readonly target: VmAccessTarget;
  /** Opens the panel at this allowlist entry. */
  readonly findHost?: string | undefined;
  /** Absent where the settings are already open. */
  readonly onOpenSettings?: (() => void) | undefined;
  /** Takes the popup's first focus: its rows aren't there until the server answers. */
  readonly ref?: Ref<HTMLDivElement>;
}) {
  const gt = useGT();
  const access = useVmAccess(target);
  const [section, setSection] = useState<SectionId | null>(
    findHost === undefined ? null : "network",
  );
  const { view, change } = access;
  const canChange = access.canManage;
  const task = target.kind === "task";
  // A draft's own choices are only on this device, so it can always drop them.
  // From the stored choices, as the view has no row for some, such as a deleted project's.
  const changed =
    target.kind === "thread"
      ? (view?.shared?.changed ?? target.changed ?? false)
      : target.change !== undefined;
  const canReset = canChange || target.kind === "draft";

  const sectionProps = (id: SectionId) => ({
    open: section === id,
    onOpenChange: (open: boolean) => setSection(open ? id : null),
  });

  return (
    <div ref={ref} tabIndex={-1} className="flex flex-col outline-none" data-vm-access-panel>
      <div className="px-3 pt-2.5 pb-2">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-medium text-sm">
            <T>VM access</T>
          </h2>
          <span role="status" className="text-muted-foreground text-xs">
            {access.saving ? <T>Saving…</T> : null}
          </span>
        </div>
        <p className="mt-0.5 text-muted-foreground text-xs leading-4">
          {task ? (
            <T>What the VMs of this task's threads may reach. Agents can't change it.</T>
          ) : (
            <T>What this thread's VM and everything in it may reach. Agents can't change it.</T>
          )}
        </p>
      </div>
      {view?.shared !== undefined && view.shared.threads > 0 ? (
        <PanelNote>
          <T>Other threads work in this VM too, with the same access.</T>
        </PanelNote>
      ) : null}
      {view?.startedVms === true ? (
        <PanelNote>
          <T>
            What you turn off here also goes off in the VMs this one started. Turning it on again
            here doesn't turn it on there.
          </T>
        </PanelNote>
      ) : null}
      {access.saveError === null ? null : (
        <PanelNote role="alert">
          <span className="text-destructive-foreground">{access.saveError}</span>
        </PanelNote>
      )}
      {!access.connected ? (
        <PanelNote>
          {access.environmentLabel === null
            ? gt`Not connected. Access shows again once this environment is back.`
            : gt`Not connected. Access shows again once ${{ environment: access.environmentLabel }} is back.`}
        </PanelNote>
      ) : access.readError !== null ? (
        <PanelNote role="alert">
          <span className="text-destructive-foreground">
            {gt`Couldn't read the access: ${{ error: access.readError }}`}
          </span>{" "}
          <InlineButton onClick={access.retry}>
            <T>Try again</T>
          </InlineButton>
        </PanelNote>
      ) : view === null ? (
        <PanelNote role="status">
          <T>Reading access…</T>
        </PanelNote>
      ) : (
        <>
          {canChange ? null : (
            <PanelNote>
              <T>This connection can't change access. That needs permission to manage providers.</T>
            </PanelNote>
          )}
          <div className="border-border/70 border-t p-1">
            <ForgeRow view={view} canChange={canChange} change={change} />
            <ReadingSection
              {...sectionProps("reading")}
              target={target}
              view={view}
              canChange={canChange}
              change={change}
            />
            <NetworkSection
              {...sectionProps("network")}
              findHost={findHost}
              task={task}
              view={view}
              canChange={canChange}
              change={change}
            />
            <CredentialsSection
              {...sectionProps("credentials")}
              task={task}
              view={view}
              canChange={canChange}
              change={change}
              removeGiven={access.removeGiven}
            />
            <McpSection
              {...sectionProps("mcp")}
              task={task}
              view={view}
              canChange={canChange}
              change={change}
            />
            <TaskRaiseSection view={view} canChange={canChange} end={access.endTaskRaise} />
          </div>
        </>
      )}
      {onOpenSettings !== undefined || (view !== null && changed) ? (
        <div className="flex items-center justify-between gap-2 border-border/70 border-t px-1.5 py-1.5">
          {onOpenSettings === undefined ? (
            <span />
          ) : (
            <Button size="xs" variant="ghost-muted" onClick={onOpenSettings}>
              <T>Project settings</T>
            </Button>
          )}
          {view !== null && changed ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!canReset}
              onClick={() => void change({ reset: true })}
            >
              <Undo2Icon />
              <T>Follow the project</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PanelNote({
  role,
  children,
}: {
  readonly role?: "alert" | "status";
  readonly children: ReactNode;
}) {
  return (
    <p role={role} className="px-3 pb-2.5 text-muted-foreground text-xs leading-4">
      {children}
    </p>
  );
}

interface AccessProps {
  readonly view: VmAccessView;
  readonly canChange: boolean;
  readonly change: (next: VmAccessChange) => Promise<unknown>;
}

interface SectionState {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

const SECTION_ROW = "flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-start text-sm";

function AccessSection({
  icon: Icon,
  title,
  rows,
  summary,
  open,
  onOpenChange,
  children,
}: SectionState & {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly rows: ReadonlyArray<{ readonly on: boolean; readonly source: string }>;
  /** Says what is on, for rows of more than one kind. */
  readonly summary?: string | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const on = rows.filter((row) => row.on).length;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} data-vm-access-section>
      <CollapsibleTrigger
        className={cn(
          SECTION_ROW,
          "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        )}
      >
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {rows.some((row) => row.source === "thread") ? <ChangedMark /> : null}
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
          {on === 0
            ? gt({ context: "nothing in this list is allowed" })`None`
            : (summary ?? (on === rows.length ? on : gt`${{ on }} of ${{ total: rows.length }}`))}
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform in-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div className="px-2 pt-0.5 pb-2">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ChangedMark() {
  return (
    <span className="shrink-0 text-primary text-xs">
      <T context="this access differs from the project's settings">Changed</T>
    </span>
  );
}

function AccessList({
  label,
  count,
  search,
  onSearch,
  children,
}: {
  readonly label: string;
  readonly count: number;
  readonly search: string;
  readonly onSearch: ((next: string) => void) | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <>
      {onSearch === null || count < SEARCH_FROM ? null : (
        <Input
          size="sm"
          type="search"
          value={search}
          placeholder={gt`Search`}
          aria-label={gt`Search ${{ list: label }}`}
          onChange={(event) => onSearch(event.target.value)}
        />
      )}
      <ul aria-label={label} className="-mx-1 max-h-60 overflow-y-auto px-1 py-1">
        {children}
      </ul>
    </>
  );
}

const matches = (search: string, ...texts: ReadonlyArray<string>) => {
  const term = search.trim().toLowerCase();
  return term === "" || texts.some((text) => text.toLowerCase().includes(term));
};

function AccessRow({
  name,
  mono = false,
  detail,
  on,
  disabled,
  onToggle,
  own,
  control,
}: {
  readonly name: string;
  readonly mono?: boolean;
  readonly detail: ReactNode;
  readonly on: boolean;
  readonly disabled: boolean;
  /** Absent for a row that can only be dropped. */
  readonly onToggle?: ((on: boolean) => void) | undefined;
  /** Set for this thread's own choice: how it goes back to the project's setting. */
  readonly own: { readonly removes: boolean; readonly reset: () => void } | null;
  /** A choice below the name, for a row that is on. */
  readonly control?: ReactNode;
}) {
  const gt = useGT();
  return (
    <li className="flex min-h-7 items-center gap-1 py-0.5">
      <div className="min-w-0 flex-1">
        <div className={cn("flex text-xs", mono && "font-mono", !on && "text-muted-foreground")}>
          <MiddleTruncate value={name} />
        </div>
        {control ? <div className="-ms-1 flex">{control}</div> : null}
        {detail ? <div className="text-2xs text-muted-foreground leading-3.5">{detail}</div> : null}
      </div>
      {own === null ? null : (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={disabled}
          aria-label={
            own.removes ? gt`Remove ${{ name }}` : gt`Use the project's setting for ${{ name }}`
          }
          title={own.removes ? gt`Remove` : gt`Use the project's setting`}
          onClick={(event) => {
            // This button goes away; its section's own controls stay.
            const row = event.currentTarget.closest("li");
            const kept = own.removes ? null : row?.querySelector<HTMLElement>('[role="switch"]');
            const section = event.currentTarget.closest("[data-vm-access-section]");
            (kept ?? section?.querySelector<HTMLElement>("input, button"))?.focus();
            own.reset();
          }}
        >
          {own.removes ? <XIcon /> : <Undo2Icon />}
        </Button>
      )}
      {onToggle === undefined ? null : (
        <Switch
          size="sm"
          checked={on}
          disabled={disabled}
          aria-label={name}
          onCheckedChange={(checked) => onToggle(checked)}
        />
      )}
    </li>
  );
}

function OwnChoice({ task, on }: { readonly task: boolean; readonly on: boolean }) {
  if (on) return task ? <T>Turned on for this task</T> : <T>Turned on for this thread</T>;
  return task ? <T>Turned off for this task</T> : <T>Turned off for this thread</T>;
}

/** Back to what the project has follows it again, so its later changes show through. */
const choice = (on: boolean, row: { readonly inherited: boolean }) =>
  on === row.inherited ? null : on;

function Empty({ children }: { readonly children: ReactNode }) {
  return <p className="py-1 text-muted-foreground text-xs leading-4">{children}</p>;
}

function NetworkSection({
  task,
  findHost = "",
  view,
  canChange,
  change,
  ...state
}: AccessProps &
  SectionState & { readonly task: boolean; readonly findHost?: string | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(findHost);
  const [tried, setTried] = useState(false);
  const rows = view.network;
  const shown = rows.filter((row) => matches(draft, row.entry));
  // Off drops a row's own choice, which must not come back for all requests.
  const [turnedOff, setTurnedOff] = useState<Readonly<Record<string, VmDownloadAccess>>>({});
  const on = rows.filter((row) => row.on);
  const validate = (download?: VmDownloadAccess) =>
    validateVmAllowlistEntry(
      draft,
      on.filter((row) => row.download === undefined).map((row) => row.entry),
      m,
      {
        downloadHosts: on.flatMap(({ entry, download }) =>
          download === undefined ? [] : [{ host: entry, ...download }],
        ),
        download,
      },
    );
  const validation = validate();
  const suggestion = suggestedVmDownload(validation.entry);
  const suggested = suggestion === undefined ? null : validate(suggestion).entry;
  // One field finds a host and adds it, so what is typed is only wrong once nothing matches it.
  const error = tried || shown.length === 0 ? validation.error : null;
  const add = (download?: VmDownloadAccess) => {
    const { entry } = validate(download);
    if (entry === null) {
      setTried(true);
      return;
    }
    const known = rows.find((row) => row.entry === entry);
    void change(
      known === undefined
        ? vmHostChange(entry, download ?? "all")
        : download === undefined
          ? vmRowSwitchChange(known, true, turnedOff[entry])
          : vmRowReachChange(known, download),
    );
    setDraft("");
    setTried(false);
  };
  return (
    <AccessSection icon={GlobeIcon} title={gt`Network`} rows={rows} {...state}>
      {/* A filter needs its field, or a short list hides rows with no way back. */}
      {canChange || rows.length >= SEARCH_FROM || draft !== "" || findHost !== "" ? (
        <div className="flex items-center gap-1.5">
          <Input
            size="sm"
            value={draft}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={canChange ? gt`Find or add a host` : gt`Search`}
            aria-label={canChange ? gt`Find or add a host` : gt`Search hosts`}
            aria-invalid={canChange && error !== null}
            onChange={(event) => {
              setDraft(event.target.value);
              setTried(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== "Enter" || !canChange) return;
              event.preventDefault();
              add();
            }}
          />
          {canChange ? (
            <Button
              size="sm"
              variant="outline"
              disabled={validation.entry === null}
              onClick={() => add()}
            >
              <T context="verb, adds a host to the allowlist">Add</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {canChange && error !== null ? (
        <p role="alert" className="pt-1 text-destructive-foreground text-xs leading-4">
          {error}
        </p>
      ) : null}
      {!canChange || error !== null ? null : suggestion !== undefined && suggested !== null ? (
        <p className="pt-1 text-muted-foreground text-xs leading-4">
          <T>Threads usually only download from this host.</T>{" "}
          <InlineButton onClick={() => add(suggestion)}>
            <T>Add as download only</T>
          </InlineButton>
        </p>
      ) : validation.heldBy !== undefined ? (
        <p className="pt-1 text-muted-foreground text-xs leading-4">
          {gt`Held to downloads by ${{ host: validation.heldBy }}`}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <Empty>
          <T>
            No hosts allowed. The VM reaches only its provider, the project's Git repository and T3
            Code.
          </T>
        </Empty>
      ) : (
        <AccessList label={gt`Hosts`} count={rows.length} search={draft} onSearch={null}>
          {shown.map((row) => {
            const own = row.source === "thread";
            return (
              <AccessRow
                key={row.entry}
                name={row.entry}
                mono
                on={row.on}
                disabled={!canChange}
                detail={
                  row.blockedBy !== undefined ? (
                    gt`Off while ${{ host: row.blockedBy }} is off`
                  ) : row.downloadOnlyBy !== undefined ? (
                    gt`Held to downloads by ${{ host: row.downloadOnlyBy }}`
                  ) : own && row.on && row.inherited ? (
                    task ? (
                      <T>Changed for this task</T>
                    ) : (
                      <T>Changed for this thread</T>
                    )
                  ) : own ? (
                    <OwnChoice task={task} on={row.on} />
                  ) : null
                }
                control={
                  row.on && row.downloadOnlyBy === undefined ? (
                    <VmReachMenu
                      entry={row.entry}
                      download={row.download}
                      disabled={!canChange}
                      onPick={(next) => void change(vmRowReachChange(row, next))}
                    />
                  ) : null
                }
                onToggle={
                  row.blockedBy === undefined
                    ? (next) => {
                        const { download } = row;
                        if (!next && download !== undefined && own) {
                          setTurnedOff((all) => ({ ...all, [row.entry]: download }));
                        }
                        void change(vmRowSwitchChange(row, next, turnedOff[row.entry]));
                      }
                    : undefined
                }
                own={
                  own
                    ? {
                        removes: !row.inherited,
                        reset: () => void change({ network: { [row.entry]: null } }),
                      }
                    : null
                }
              />
            );
          })}
        </AccessList>
      )}
    </AccessSection>
  );
}

function CredentialsSection({
  task,
  view,
  canChange,
  change,
  removeGiven,
  ...state
}: AccessProps &
  SectionState & {
    readonly task: boolean;
    readonly removeGiven: (host: string) => Promise<unknown>;
  }) {
  const gt = useGT();
  const m = useMessages();
  const [search, setSearch] = useState("");
  const rows = view.credentials;
  const given = (view.given ?? []).map((row) => ({
    ...row,
    on: row.reachable && row.replacedBy === undefined,
    source: "given",
  }));
  const count = rows.length + given.length;
  return (
    <AccessSection
      icon={KeyRoundIcon}
      title={gt`Credentials`}
      rows={[...rows, ...given]}
      {...state}
    >
      {count === 0 ? (
        <Empty>
          <T>The project has no network credentials.</T>
        </Empty>
      ) : (
        <AccessList label={gt`Credentials`} count={count} search={search} onSearch={setSearch}>
          {rows
            .filter((row) => matches(search, row.entry))
            .map((row) => {
              const { scheme } = row;
              const follow = () => void change({ credentials: { [row.entry]: null } });
              return (
                <AccessRow
                  key={row.entry}
                  name={row.entry}
                  mono
                  on={row.on}
                  disabled={!canChange}
                  detail={
                    scheme === undefined ? (
                      <T>Off, and no longer in the project's settings</T>
                    ) : row.on && !row.reachable ? (
                      <T>Not sent: its host isn't allowed</T>
                    ) : row.source === "thread" ? (
                      <OwnChoice task={task} on={row.on} />
                    ) : (
                      m(
                        VM_CREDENTIAL_KIND_LABELS[
                          vmCredentialKind({
                            scheme,
                            ...(row.name === undefined ? {} : { name: row.name }),
                          })
                        ],
                      )
                    )
                  }
                  onToggle={
                    scheme === undefined
                      ? undefined
                      : (on) =>
                          on ? follow() : void change({ credentials: { [row.entry]: false } })
                  }
                  own={scheme === undefined ? { removes: true, reset: follow } : null}
                />
              );
            })}
          {given
            .filter((row) => matches(search, row.host))
            .map((row) => (
              <AccessRow
                key={`given:${row.host}`}
                name={row.host}
                mono
                on={row.on}
                disabled={!canChange}
                detail={vmGivenCredentialDetail(row, m)}
                own={{ removes: true, reset: () => void removeGiven(row.host) }}
              />
            ))}
        </AccessList>
      )}
    </AccessSection>
  );
}

function McpSection({
  task,
  view,
  canChange,
  change,
  ...state
}: AccessProps & SectionState & { readonly task: boolean }) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const rows = view.mcpServers;
  return (
    <AccessSection icon={PlugIcon} title={gt`MCP servers`} rows={rows} {...state}>
      {rows.length === 0 ? (
        <Empty>
          <T>No MCP server is allowed in VM threads. Allow one in Settings, under VM threads.</T>
        </Empty>
      ) : (
        <AccessList
          label={gt`MCP servers`}
          count={rows.length}
          search={search}
          onSearch={setSearch}
        >
          {rows
            .filter((row) => matches(search, row.name))
            .map((row) => {
              const own = row.source === "thread";
              return (
                <AccessRow
                  key={row.name}
                  name={row.name}
                  on={row.on}
                  disabled={!canChange}
                  detail={
                    row.unavailable ? (
                      <T>Not allowed in VM threads</T>
                    ) : own ? (
                      <OwnChoice task={task} on={row.on} />
                    ) : null
                  }
                  onToggle={
                    row.unavailable
                      ? undefined
                      : (on) => void change({ mcpServers: { [row.name]: choice(on, row) } })
                  }
                  own={
                    own
                      ? {
                          removes: row.unavailable === true,
                          reset: () => void change({ mcpServers: { [row.name]: null } }),
                        }
                      : null
                  }
                />
              );
            })}
        </AccessList>
      )}
    </AccessSection>
  );
}

/** Only what the user raised: the limits themselves are the project's settings. */
function TaskRaiseSection({
  view,
  canChange,
  end,
}: {
  readonly view: VmAccessView;
  readonly canChange: boolean;
  readonly end: (limit: VmRaisableTaskLimit) => Promise<unknown>;
}) {
  const m = useMessages();
  return vmTaskRaiseRows(view, m).map((row) => (
    <div key={row.limit} className="pt-1.5">
      <div className={SECTION_ROW}>
        <ListChecksIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{row.name}</span>
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{row.value}</span>
        <Button
          size="xs"
          variant="outline"
          disabled={!canChange}
          aria-label={row.end}
          onClick={(event) => {
            // This row goes away; the panel stays.
            event.currentTarget.closest<HTMLElement>("[data-vm-access-panel]")?.focus();
            void end(row.limit);
          }}
        >
          <T context="verb, ends a raised limit">End</T>
        </Button>
      </div>
      <p className="ps-8 pe-2 text-muted-foreground text-xs leading-4">{row.detail}</p>
    </div>
  ));
}

function ForgeRow({ view, canChange, change }: AccessProps) {
  const gt = useGT();
  const own = view.forge.source === "thread";
  return (
    <div className="pb-1.5">
      <div className={SECTION_ROW}>
        <PullRequestGlyph.pullRequest
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate">{gt`Forge`}</span>
        {own ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={!canChange}
            aria-label={gt`Use the project's setting for ${{ name: gt`Forge` }}`}
            title={gt`Use the project's setting`}
            onClick={() => void change({ forge: null })}
          >
            <Undo2Icon />
          </Button>
        ) : null}
        <VmForgeAccessSelect
          value={view.forge.value}
          disabled={!canChange}
          onChange={(forge: VmForgeAccess) =>
            void change({ forge: forge === view.forge.inherited ? null : forge })
          }
        />
      </div>
      <p className="ps-8 pe-2 text-muted-foreground text-xs leading-4">
        <T>
          GitHub pull requests and CI logs, with your account. Whatever you pick, the VM can push to
          any of the project's branches, main included.
        </T>
      </p>
    </div>
  );
}

function ReadingSection({
  target,
  view,
  canChange,
  change,
  ...state
}: AccessProps & SectionState & { readonly target: VmAccessTarget }) {
  const gt = useGT();
  const m = useMessages();
  const [search, setSearch] = useState("");
  const projects = useProjects();
  const threads = useDestinationThreadShells(state.open);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(state.open ? [target.environmentId] : [], search, { titlesOnly: true });
  const { rows, shown, summary } = vmReadingRows(
    view,
    {
      environmentId: target.environmentId,
      threadId: target.kind === "thread" ? target.threadId : undefined,
    },
    { projects, threads },
    search,
    m,
  );
  return (
    <AccessSection
      icon={FolderSearchIcon}
      title={gt({ context: "what a VM's agents can read" })`Can read`}
      rows={rows.map(({ on, own }) => ({ on, source: own ? "thread" : "project" }))}
      summary={summary}
      {...state}
    >
      <Empty>
        <T>
          Threads you hand over, and every VM thread in the projects that are on. Agents read them,
          but can't change them.
        </T>
      </Empty>
      <Input
        size="sm"
        type="search"
        value={search}
        placeholder={gt`Find a thread or project`}
        aria-label={gt`Find a thread or project`}
        onChange={(event) => setSearch(event.target.value)}
      />
      {search !== "" && shown.length === 0 ? (
        <Empty>
          <T>No VM thread or project with that title.</T>
        </Empty>
      ) : (
        <AccessList
          label={gt`Threads and projects`}
          count={shown.length}
          search={search}
          onSearch={null}
        >
          {shown.map(({ key, title, detail, on, own, toggle, undo }) => (
            <AccessRow
              key={key}
              name={title}
              on={on}
              disabled={!canChange}
              detail={detail ?? (own ? <OwnChoice task={target.kind === "task"} on={on} /> : null)}
              onToggle={toggle && ((next) => void change(toggle(next)))}
              own={undo ? { removes: undo.removes, reset: () => void change(undo.change) } : null}
            />
          ))}
        </AccessList>
      )}
    </AccessSection>
  );
}
