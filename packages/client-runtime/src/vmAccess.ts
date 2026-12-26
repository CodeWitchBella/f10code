import type { ProjectId, VmAccessChange, VmAccessView } from "@t3tools/contracts";
import { applyVmAccessChange, type VmAccessOwner } from "@t3tools/shared/vmAccess";

/**
 * Nothing acts on the forge and readable-project choices yet, so clients leave their rows out:
 * a control that does nothing misleads. Turn this on with the steps that enforce them.
 */
export const VM_FORGE_AND_READING_ENFORCED: boolean = false;

/** Whether a thread chose any of its access itself, as opposed to following its project. */
export function hasOwnVmAccess(thread: VmAccessOwner): boolean {
  return (
    thread.vmAccess !== undefined || Object.keys(thread.toolOverrides?.mcpServers ?? {}).length > 0
  );
}

/**
 * What a draft or a scheduled task keeps after `change`, holding only choices; undefined when it
 * follows its project. The server merges a started thread's own.
 */
export function mergeVmAccessChange(
  current: VmAccessChange | undefined,
  change: VmAccessChange,
): VmAccessChange | undefined {
  const { vmAccess, toolOverrides } = applyVmAccessChange(
    applyVmAccessChange({}, current ?? {}),
    change,
  );
  const mcpServers = toolOverrides?.mcpServers;
  if (vmAccess === undefined && mcpServers === undefined) return undefined;
  return { ...vmAccess, ...(mcpServers === undefined ? {} : { mcpServers }) };
}

interface AccessRow {
  readonly on: boolean;
  readonly inherited: boolean;
  readonly source: VmAccessView["forge"]["source"];
}

function previewRows<Row extends AccessRow>(
  rows: ReadonlyArray<Row>,
  nameOf: (row: Row) => string,
  change: Readonly<Record<string, boolean | null>> | undefined,
  reset: boolean,
  /** The row a name turned on gets; null for a list only the settings add to, whose rows all stay. */
  added: ((name: string) => Row) | null,
): ReadonlyArray<Row> {
  const chosen = change ?? {};
  const seen = new Set(rows.map(nameOf));
  return [
    ...rows.flatMap((row) => {
      const name = nameOf(row);
      const value = Object.hasOwn(chosen, name) ? chosen[name] : reset ? null : undefined;
      if (value === undefined) return [row];
      if (value !== null) return [{ ...row, on: value, source: "thread" as const }];
      if (row.source !== "thread") return [row];
      return row.inherited || added === null
        ? [{ ...row, on: row.inherited, source: "project" as const }]
        : [];
    }),
    ...Object.keys(chosen).flatMap((name) =>
      added !== null && chosen[name] === true && !seen.has(name) ? [added(name)] : [],
    ),
  ];
}

/**
 * `view` as `change` will leave it, to show while the server works out the real one: what one
 * choice does to another, such as a wildcard it blocks, only the server's answer has.
 */
export function previewVmAccess(view: VmAccessView, change: VmAccessChange): VmAccessView {
  const reset = change.reset === true;
  const own = { on: true, inherited: false, source: "thread" as const };
  const forge = change.forge === undefined && reset ? null : change.forge;
  return {
    forge:
      forge === undefined || (forge === null && view.forge.source !== "thread")
        ? view.forge
        : {
            value: forge ?? view.forge.inherited,
            inherited: view.forge.inherited,
            source: forge === null ? "project" : "thread",
          },
    readableProjects: previewRows(
      view.readableProjects,
      (row) => row.projectId,
      change.readableProjects,
      reset,
      (projectId) => ({ ...own, projectId: projectId as ProjectId }),
    ),
    network: previewRows(
      view.network,
      (row) => row.entry,
      change.network,
      reset,
      (entry) => ({ ...own, entry }),
    ),
    // One that only the thread's own choice kept listed goes with it.
    credentials: previewRows(
      view.credentials,
      (row) => row.entry,
      change.credentials,
      reset,
      null,
    ).filter((row) => row.scheme !== undefined || row.source === "thread"),
    mcpServers: previewRows(
      view.mcpServers,
      (row) => row.name,
      change.mcpServers,
      reset,
      null,
    ).filter((row) => row.unavailable !== true || row.source === "thread"),
  };
}
