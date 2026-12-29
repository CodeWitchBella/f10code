import { LegendList } from "@legendapp/list/react-native";
import {
  suggestedVmDownload,
  validateVmAllowlistEntry,
  VM_CREDENTIAL_KIND_LABELS,
  VM_FORGE_ACCESS_LABELS,
  VM_FORGE_ACCESS_OPTIONS,
  VM_DOWNLOAD_ONLY_ABOUT,
  vmCredentialKind,
  vmGivenCredentialDetail,
  type VmReadingRow,
  vmReachChoices,
  vmReachLabel,
  vmReadingRows,
  vmRowReachChange,
  vmRowSwitchChange,
} from "@t3tools/client-runtime/vm-access";
import { vmTaskRaiseRows } from "@t3tools/client-runtime/vm-task-limit-request";
import type { VmDownloadAccess } from "@t3tools/contracts";
import { vmHostChange } from "@t3tools/shared/vmAccess";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Platform, Pressable, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { groupedListInsets, READABLE_WIDTH_STYLE } from "../../components/ui/listMetrics";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { SearchField } from "../../components/ui/SearchField";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useDestinationThreadShells, useProjects } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useVmAccess, type VmAccessTarget } from "./useVmAccess";

/** A list this long gets a search field; a shorter one is read at a glance. */
const SEARCH_FROM = 8;

type SectionId = "forge" | "reading" | "network" | "credentials" | "mcp" | "tasks";

interface AccessRow {
  readonly id: string;
  /** Where `id` alone doesn't tell the rows of a section apart. */
  readonly key?: string;
  readonly on: boolean;
  readonly own: boolean;
  readonly detail: string | undefined;
  /** What a host that is on takes, and how to pick another. */
  readonly reach?:
    | {
        readonly download: VmDownloadAccess | undefined;
        readonly onPick: (next: "all" | VmDownloadAccess) => void;
      }
    | undefined;
  /** Absent for a row that can only be dropped. */
  readonly onToggle?: ((on: boolean) => void) | undefined;
  /** Drops this target's own choice, and with `removes` the row itself. */
  readonly undo?:
    | { readonly removes: boolean; readonly run: () => void; readonly label?: string }
    | undefined;
}

interface AccessSection {
  readonly id: SectionId;
  readonly icon: AppSymbolName;
  readonly title: string;
  readonly empty: string;
  readonly rows: ReadonlyArray<AccessRow>;
  /** What a search of this section shows; without it, the rows that match. */
  readonly found?: ReadonlyArray<AccessRow>;
  readonly about?: string;
  /** Rows of which one is on. The header names it instead of counting. */
  readonly oneOf?: { readonly chosen: string };
  /** Says what is on, for rows of more than one kind. */
  readonly summary?: string | undefined;
}

type Item = { readonly key: string; readonly section: AccessSection } & (
  | { readonly kind: "section" }
  | { readonly kind: "field" | "empty" | "about"; readonly last: boolean }
  | { readonly kind: "row"; readonly last: boolean; readonly row: AccessRow }
);

/** Back to what the project has follows it again, so its later changes show through. */
const choice = (on: boolean, row: { readonly inherited: boolean }) =>
  on === row.inherited ? null : on;

/** The list for choices kept on this device, which have nothing to save. */
export function LocalVmAccessList({ target }: { readonly target: VmAccessTarget }) {
  return <VmAccessList target={target} access={useVmAccess(target)} />;
}

/**
 * What a VM thread, a draft or a scheduled task's threads may reach. Every row shows what is in
 * effect; one chosen here says so and leads back to the project's setting. The web's VmAccessPanel
 * is its counterpart: keep their rules and wording the same.
 */
export function VmAccessList({
  target,
  access,
  findHost = "",
}: {
  readonly target: VmAccessTarget;
  readonly access: ReturnType<typeof useVmAccess>;
  /** Opens the list at this allowlist entry. */
  readonly findHost?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState<SectionId | null>(findHost === "" ? null : "network");
  const [search, setSearch] = useState(findHost);
  const [tried, setTried] = useState(false);
  // Off drops a row's own choice, which must not come back for all requests.
  const [turnedOff, setTurnedOff] = useState<Readonly<Record<string, VmDownloadAccess>>>({});
  const fieldRef = useRef<TextInputInstance | null>(null);
  const { view, change, removeGiven, endTaskRaise, canManage } = access;
  const raised = view === null ? [] : vmTaskRaiseRows(view, m);
  const task = target.kind === "task";
  // From the stored choices, as the view has no row for some.
  const changed =
    target.kind === "thread"
      ? (view?.shared?.changed ?? target.changed ?? false)
      : target.change !== undefined;
  // A draft's own choices are only on this device, so it can always drop them.
  const canReset = target.kind === "draft" || (access.connected && canManage);

  const ownChoice = (on: boolean) =>
    on
      ? task
        ? gt`Turned on for this task`
        : gt`Turned on for this thread`
      : task
        ? gt`Turned off for this task`
        : gt`Turned off for this thread`;

  const projects = useProjects();
  const threads = useDestinationThreadShells();
  const readingSearch = open === "reading" ? search : "";
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(open === "reading" ? [target.environmentId] : [], readingSearch, {
    titlesOnly: true,
  });
  const readingRow = (row: VmReadingRow): AccessRow => {
    const { key, title, on, own, toggle, undo } = row;
    return {
      id: title,
      key,
      on,
      own,
      detail: row.detail ?? (own ? ownChoice(on) : undefined),
      onToggle: toggle && ((next) => void change(toggle(next))),
      undo: undo && { removes: undo.removes, run: () => void change(undo.change) },
    };
  };
  const reading =
    view === null
      ? { rows: [], shown: [], summary: undefined }
      : vmReadingRows(
          view,
          {
            environmentId: target.environmentId,
            threadId: target.kind === "thread" ? target.threadId : undefined,
          },
          { projects, threads },
          readingSearch,
          m,
        );

  const sections: ReadonlyArray<AccessSection> =
    view === null
      ? []
      : [
          {
            id: "forge",
            icon: PullRequestGlyph.pullRequest,
            title: gt`Forge`,
            empty: "",
            oneOf: {
              chosen: m(VM_FORGE_ACCESS_LABELS[view.forge.value]),
            },
            about: gt`GitHub pull requests and CI logs, with your account. Whatever you pick, the VM can push to any of the project's branches, main included.`,
            rows: VM_FORGE_ACCESS_OPTIONS.map((option) => ({
              id: m(VM_FORGE_ACCESS_LABELS[option]),
              on: option === view.forge.value,
              own: option === view.forge.value && view.forge.source === "thread",
              detail: option === view.forge.inherited ? gt`The project's setting` : undefined,
              onToggle: () =>
                void change({ forge: option === view.forge.inherited ? null : option }),
            })),
          },
          {
            id: "reading",
            icon: "folder",
            title: gt({ context: "what a VM's agents can read" })`Can read`,
            about: gt`Threads you hand over, and every VM thread in the projects that are on. Agents read them, but can't change them.`,
            empty: gt`No VM thread or project with that title.`,
            rows: reading.rows.map(readingRow),
            found: reading.shown.map(readingRow),
            summary: reading.summary,
          },
          {
            id: "network",
            icon: "globe",
            title: gt`Network`,
            about: m(VM_DOWNLOAD_ONLY_ABOUT),
            empty: gt`No hosts allowed. The VM reaches only its provider, the project's Git repository and T3 Code.`,
            rows: view.network.map((row) => {
              const own = row.source === "thread";
              return {
                id: row.entry,
                on: row.on,
                own,
                detail:
                  row.blockedBy !== undefined
                    ? gt`Off while ${{ host: row.blockedBy }} is off`
                    : row.downloadOnlyBy !== undefined
                      ? gt`Held to downloads by ${{ host: row.downloadOnlyBy }}`
                      : own && row.on && row.inherited
                        ? task
                          ? gt`Changed for this task`
                          : gt`Changed for this thread`
                        : own
                          ? ownChoice(row.on)
                          : undefined,
                reach:
                  row.on && row.downloadOnlyBy === undefined
                    ? {
                        download: row.download,
                        onPick: (next) => void change(vmRowReachChange(row, next)),
                      }
                    : undefined,
                onToggle:
                  row.blockedBy === undefined
                    ? (on) => {
                        const { download } = row;
                        if (!on && own && download !== undefined) {
                          setTurnedOff((all) => ({ ...all, [row.entry]: download }));
                        }
                        void change(vmRowSwitchChange(row, on, turnedOff[row.entry]));
                      }
                    : undefined,
                undo: own
                  ? {
                      removes: !row.inherited,
                      run: () => void change({ network: { [row.entry]: null } }),
                    }
                  : undefined,
              };
            }),
          },
          {
            id: "credentials",
            icon: "key",
            title: gt`Credentials`,
            empty: gt`The project has no network credentials.`,
            rows: [
              ...view.credentials.map((row): AccessRow => {
                const { scheme } = row;
                const follow = () => void change({ credentials: { [row.entry]: null } });
                const own = row.source === "thread";
                return {
                  id: row.entry,
                  on: row.on,
                  own,
                  detail:
                    scheme === undefined
                      ? gt`Off, and no longer in the project's settings`
                      : row.on && !row.reachable
                        ? gt`Not sent: its host isn't allowed`
                        : own
                          ? ownChoice(row.on)
                          : m(
                              VM_CREDENTIAL_KIND_LABELS[
                                vmCredentialKind({
                                  scheme,
                                  ...(row.name === undefined ? {} : { name: row.name }),
                                })
                              ],
                            ),
                  onToggle:
                    scheme === undefined
                      ? undefined
                      : (on) =>
                          on ? follow() : void change({ credentials: { [row.entry]: false } }),
                  undo: scheme === undefined ? { removes: true, run: follow } : undefined,
                };
              }),
              ...(view.given ?? []).map((row): AccessRow => ({
                id: row.host,
                // The settings can have one for the same host.
                key: `given:${row.host}`,
                on: row.reachable && row.replacedBy === undefined,
                own: false,
                detail: vmGivenCredentialDetail(row, m),
                undo: { removes: true, run: () => void removeGiven(row.host) },
              })),
            ],
          },
          {
            id: "mcp",
            icon: "cable.connector",
            title: gt`MCP servers`,
            empty: gt`No MCP server is allowed in VM threads. Allow one in Settings on web or desktop, under VM threads.`,
            rows: view.mcpServers.map((row) => {
              const own = row.source === "thread";
              return {
                id: row.name,
                on: row.on,
                own,
                detail: row.unavailable
                  ? gt`Not allowed in VM threads`
                  : own
                    ? ownChoice(row.on)
                    : undefined,
                onToggle: row.unavailable
                  ? undefined
                  : (on) => void change({ mcpServers: { [row.name]: choice(on, row) } }),
                undo: own
                  ? {
                      removes: row.unavailable === true,
                      run: () => void change({ mcpServers: { [row.name]: null } }),
                    }
                  : undefined,
              };
            }),
          },
          // Only what the user raised: the limits themselves are the project's settings.
          ...(raised.length === 0
            ? []
            : [
                {
                  id: "tasks" as const,
                  icon: "list.bullet.indent" as const,
                  title: gt`Raised task limits`,
                  empty: "",
                  rows: raised.map((row) => ({
                    id: `${row.name}: ${row.value}`,
                    on: true,
                    own: false,
                    detail: row.detail,
                    undo: {
                      removes: true,
                      run: () => void endTaskRaise(row.limit),
                      label: row.end,
                    },
                  })),
                },
              ]),
        ];

  const term = search.trim().toLowerCase();
  const items = sections.flatMap((section): ReadonlyArray<Item> => {
    const head = { key: `section:${section.id}`, kind: "section", section } as const;
    if (section.id !== open) return [head];
    const field =
      section.rows.length >= SEARCH_FROM ||
      search !== "" ||
      findHost !== "" ||
      section.found !== undefined ||
      (section.id === "network" && canManage);
    const rows = (
      section.found ?? section.rows.filter((row) => row.id.toLowerCase().includes(term))
    ).map((row, index, all) => ({
      key: `row:${section.id}:${row.key ?? row.id}`,
      kind: "row" as const,
      section,
      row,
      last: index === all.length - 1,
    }));
    const empty = (section.found ?? section.rows).length === 0;
    return [
      head,
      ...(section.about === undefined
        ? []
        : [{ key: `about:${section.id}`, kind: "about", section, last: false } as const]),
      ...(field
        ? [
            {
              key: `field:${section.id}`,
              kind: "field",
              section,
              last: !empty && rows.length === 0,
            } as const,
          ]
        : []),
      ...(empty
        ? [{ key: `empty:${section.id}`, kind: "empty", section, last: true } as const]
        : rows),
    ];
  });

  const networkRows = view?.network ?? [];
  const onRows = networkRows.filter((row) => row.on);
  const validate = (download?: VmDownloadAccess) =>
    validateVmAllowlistEntry(
      search,
      onRows.filter((row) => row.download === undefined).map((row) => row.entry),
      m,
      {
        downloadHosts: onRows.flatMap(({ entry, download }) =>
          download === undefined ? [] : [{ host: entry, ...download }],
        ),
        download,
      },
    );
  const validation = validate();
  const suggestion = suggestedVmDownload(validation.entry);
  const suggested = suggestion === undefined ? null : validate(suggestion).entry;
  // One field finds a host and adds it, so what is typed is only wrong once nothing matches it.
  const hostError =
    tried || !networkRows.some((row) => row.entry.toLowerCase().includes(term))
      ? validation.error
      : null;
  const addHost = (download?: VmDownloadAccess) => {
    const { entry } = validate(download);
    if (entry === null) {
      setTried(true);
      return;
    }
    const known = networkRows.find((row) => row.entry === entry);
    void change(
      known === undefined
        ? vmHostChange(entry, download ?? "all")
        : download === undefined
          ? vmRowSwitchChange(known, true, turnedOff[entry])
          : vmRowReachChange(known, download),
    );
    setSearch("");
    setTried(false);
  };

  const renderField = (section: AccessSection) => {
    const adds = section.id === "network" && canManage;
    const label = adds
      ? gt`Find or add a host`
      : section.id === "reading"
        ? gt`Find a thread or project`
        : null;
    return (
      <View className="gap-2 px-4 pt-1 pb-3">
        <View className="flex-row flex-wrap items-center gap-2">
          <View className="min-w-[180px] flex-1 flex-row">
            <SearchField
              autoFocus={false}
              inputRef={fieldRef}
              value={search}
              onChangeText={(next) => {
                setSearch(next);
                setTried(false);
              }}
              onSubmit={adds ? () => addHost() : undefined}
              placeholder={label ?? gt`Search`}
              accessibilityLabel={label ?? gt`Search ${{ list: section.title }}`}
              clearAccessibilityLabel={gt`Clear search`}
            />
          </View>
          {adds ? (
            <Button
              label={gt({ context: "verb, adds a host to the allowlist" })`Add`}
              disabled={validation.entry === null}
              onPress={() => addHost()}
            />
          ) : null}
        </View>
        {adds && hostError !== null ? (
          <Text
            accessibilityLiveRegion="polite"
            textRole="footnote"
            className="px-1 text-danger-foreground"
          >
            {hostError}
          </Text>
        ) : adds && suggestion !== undefined && suggested !== null ? (
          <View className="gap-2">
            <Text textRole="footnote" className="px-1 text-foreground-muted">
              <T>Threads usually only download from this host.</T>
            </Text>
            <Button
              label={gt`Add as download only`}
              tone="secondary"
              onPress={() => addHost(suggestion)}
            />
          </View>
        ) : adds && validation.heldBy !== undefined ? (
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            {gt`Held to downloads by ${{ host: validation.heldBy }}`}
          </Text>
        ) : null}
      </View>
    );
  };

  const renderItem = ({ item }: { readonly item: Item }) => {
    if (item.kind === "section") {
      return (
        <SectionHeader
          section={item.section}
          open={item.section.id === open}
          onPress={() => {
            setOpen(item.section.id === open ? null : item.section.id);
            setSearch("");
            setTried(false);
          }}
        />
      );
    }
    return (
      <SectionBody last={item.last}>
        {item.kind === "row" && item.section.oneOf !== undefined ? (
          // The row paints its own background, which would square the card's corners.
          <View
            className="overflow-hidden"
            style={{
              borderBottomLeftRadius: item.last ? LIST_SECTION_RADIUS : 0,
              borderBottomRightRadius: item.last ? LIST_SECTION_RADIUS : 0,
            }}
          >
            <ListChoiceRow
              label={item.row.id}
              {...(item.row.detail === undefined ? {} : { description: item.row.detail })}
              selected={item.row.on}
              disabled={!canManage}
              onPress={() => item.row.onToggle?.(true)}
            />
          </View>
        ) : item.kind === "row" ? (
          <Row row={item.row} disabled={!canManage} />
        ) : item.kind === "field" ? (
          renderField(item.section)
        ) : (
          <Text textRole="footnote" className="px-4 pt-1 pb-2 text-foreground-muted">
            {item.kind === "about" ? item.section.about : item.section.empty}
          </Text>
        )}
      </SectionBody>
    );
  };

  const margins = groupedListInsets(false);
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      data={items}
      extraData={[open, search, tried, canManage]}
      keyExtractor={(item) => item.key}
      getItemType={(item) => item.kind}
      estimatedItemSize={64}
      renderItem={renderItem}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[
        READABLE_WIDTH_STYLE,
        {
          paddingHorizontal: margins.paddingHorizontal,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 16) + 16,
        },
      ]}
      ListHeaderComponent={
        <View className="gap-3 pb-3">
          <Text textRole="footnote" className="px-4 text-foreground-muted">
            {task ? (
              <T>What the VMs of this task's threads may reach. Agents can't change it.</T>
            ) : (
              <T>What this thread's VM and everything in it may reach. Agents can't change it.</T>
            )}
          </Text>
          {view?.shared !== undefined && view.shared.threads > 0 ? (
            <Text textRole="footnote" className="px-4 text-foreground-muted">
              <T>Other threads work in this VM too, with the same access.</T>
            </Text>
          ) : null}
          {view?.startedVms === true ? (
            <Text textRole="footnote" className="px-4 text-foreground-muted">
              <T>
                What you turn off here also goes off in the VMs this one started. Turning it on
                again here doesn't turn it on there.
              </T>
            </Text>
          ) : null}
          {!access.connected ? (
            <Notice
              icon="info.circle"
              message={
                access.environmentLabel === null
                  ? gt`Not connected. Access shows again once this environment is back.`
                  : gt`Not connected. Access shows again once ${{ environment: access.environmentLabel }} is back.`
              }
            />
          ) : access.readError !== null ? (
            <>
              <Notice
                tone="danger"
                message={gt`Couldn't read the access: ${{ error: access.readError }}`}
              />
              <Button label={gt`Try again`} onPress={access.retry} />
            </>
          ) : view === null ? (
            <Centered>
              <AppActivityIndicator />
              <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
                <T>Reading access…</T>
              </Text>
            </Centered>
          ) : canManage ? null : (
            <Notice
              icon={{ ios: "lock", android: "lock" }}
              message={gt`This connection can't change access. That needs permission to manage providers.`}
            />
          )}
        </View>
      }
      ListFooterComponent={
        changed ? (
          <View className="items-center pt-3">
            <Button
              icon="arrow.uturn.backward"
              label={gt`Follow the project`}
              disabled={!canReset}
              onPress={() => void change({ reset: true })}
            />
          </View>
        ) : null
      }
    />
  );
}

function Centered({ children }: { readonly children: ReactNode }) {
  return <View className="items-center gap-3 py-8">{children}</View>;
}

function SectionHeader({
  section,
  open,
  onPress,
}: {
  readonly section: AccessSection;
  readonly open: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const on = section.rows.filter((row) => row.on).length;
  const count =
    section.oneOf !== undefined
      ? section.oneOf.chosen
      : on === 0
        ? gt({ context: "nothing in this list is allowed" })`None`
        : (section.summary ??
          (on === section.rows.length
            ? String(on)
            : gt`${{ on }} of ${{ total: section.rows.length }}`));
  const changed = section.rows.some((row) => row.own)
    ? gt({ context: "this access differs from the project's settings" })`Changed`
    : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[section.title, count, changed].filter(Boolean).join(", ")}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      className="overflow-hidden bg-grouped-card active:opacity-70"
      style={{
        marginTop: groupedListInsets(false).gap,
        borderTopLeftRadius: LIST_SECTION_RADIUS,
        borderTopRightRadius: LIST_SECTION_RADIUS,
        borderBottomLeftRadius: open ? 0 : LIST_SECTION_RADIUS,
        borderBottomRightRadius: open ? 0 : LIST_SECTION_RADIUS,
      }}
    >
      <ListRowLayout
        icon={section.icon}
        label={section.title}
        accessory={
          <View className="shrink-0 flex-row items-center gap-2">
            {changed === null ? null : (
              <Text textRole="footnote" className="text-primary-text">
                {changed}
              </Text>
            )}
            <Text textRole="footnote" className="text-foreground-muted">
              {count}
            </Text>
            <SymbolView
              name={open ? "chevron.up" : "chevron.down"}
              size={16}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          </View>
        }
      />
    </Pressable>
  );
}

/** One list item of an open section's card. */
function SectionBody({ last, children }: { readonly last: boolean; readonly children: ReactNode }) {
  const radius = last ? LIST_SECTION_RADIUS : 0;
  return (
    <View style={{ paddingBottom: last ? 8 : 0 }}>
      {/* Reaches under the item above, or fractional positions leave seams in the card. */}
      <View
        className="absolute inset-x-0 bottom-0 bg-grouped-card"
        style={{ top: -1, borderBottomLeftRadius: radius, borderBottomRightRadius: radius }}
      />
      {children}
    </View>
  );
}

function Row({ row, disabled }: { readonly row: AccessRow; readonly disabled: boolean }) {
  const gt = useGT();
  const { onToggle, undo } = row;
  return (
    <View className="min-h-14 flex-row items-center gap-3 px-4 py-1">
      <View className="min-w-0 flex-1 py-1">
        <Text textRole="body" className={row.on ? "text-foreground" : "text-foreground-muted"}>
          {row.id}
        </Text>
        {row.detail === undefined ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {row.detail}
          </Text>
        )}
        {row.reach === undefined ? null : (
          <ReachMenu entry={row.id} disabled={disabled} {...row.reach} />
        )}
      </View>
      <View className="shrink-0 flex-row items-center gap-1">
        {undo === undefined ? null : (
          <IconButton
            icon={undo.removes ? "xmark" : "arrow.uturn.backward"}
            disabled={disabled}
            accessibilityLabel={
              undo.label ??
              (undo.removes
                ? gt`Remove ${{ name: row.id }}`
                : gt`Use the project's setting for ${{ name: row.id }}`)
            }
            onPress={undo.run}
          />
        )}
        {onToggle === undefined ? null : (
          <ThemedSwitch
            accessibilityLabel={row.id}
            {...(row.detail === undefined ? {} : { accessibilityHint: row.detail })}
            disabled={disabled}
            style={{ alignSelf: "center" }}
            value={row.on}
            onValueChange={onToggle}
          />
        )}
      </View>
    </View>
  );
}

/** What a host takes: all requests, or only downloads, and as which registry. */
function ReachMenu({
  entry,
  download,
  disabled,
  onPick,
}: NonNullable<AccessRow["reach"]> & { readonly entry: string; readonly disabled: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const label = vmReachLabel(download, m);
  const { reach, options } = vmReachChoices(entry, download, m);
  const choices = [...reach, ...options];
  const value = (
    <View className="min-h-8 flex-row items-center gap-1 self-start">
      <Text
        textRole="footnote"
        className={disabled ? "text-foreground-muted" : "text-primary-text"}
      >
        {label}
      </Text>
      {disabled ? null : (
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      )}
    </View>
  );
  if (disabled) return value;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`What ${{ host: entry }} takes: ${{ choice: label }}`}
      actions={choices.map((choice) => ({
        id: choice.id,
        title: choice.label,
        subtitle: choice.detail,
        state: choice.on ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => {
        const picked = choices.find(({ id }) => id === nativeEvent.event);
        if (picked === undefined || (picked.on && reach.includes(picked))) return;
        onPick(picked.next);
      }}
    >
      {value}
    </Menu>
  );
}
