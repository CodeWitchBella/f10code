import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { vmReachLabel } from "@t3tools/client-runtime/vm-access";
import {
  allowVmHosts,
  fillsVmSetupCache,
  missingVmHosts,
  vmSetupLockfile,
  vmSetupSuggestion,
  vmSetupSuggestionReads,
  type VmSetupTool,
  vmSetupTools,
} from "@t3tools/client-runtime/vm-setup-suggestions";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { F10_PROJECT_FILE_NAME } from "@t3tools/contracts/f10ProjectFile";
import type { VmSetup } from "@t3tools/contracts/vm";
import { parseF10ProjectFile } from "@t3tools/shared/f10ProjectFile";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Result from "effect/Result";
import { T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { vcsEnvironment } from "../../state/vcs";
import { useProjectEntriesQuery, useProjectFileQuery } from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { readProjectFile } from "./vmSetupProjectFileRead";
import type { VmSetupFileDraft } from "./VmSetupFileDialog";

const VmSetupFileDialog = lazy(() =>
  import("./VmSetupFileDialog").then((module) => ({ default: module.VmSetupFileDialog })),
);

/** What a VM image's apt installs from. An image made on a checkout isn't pinned to a snapshot. */
const APT_HOST = import.meta.env.DEV ? "deb.debian.org" : "snapshot.debian.org";

interface VmSetupProjectFileProps {
  readonly project: SidebarProjectGroupMember;
  /** What the fields hold. Undefined while that can't be saved. */
  readonly setup: VmSetup | undefined;
  /** Both null when this connection can't change the setting. */
  readonly onAdd: ((added: VmSetup) => void) | null;
  readonly onClear: (() => void) | null;
}

/**
 * What the project's folder offers for its setup: suggestions for the lockfiles in it, and writing
 * the setup to its `.f10code.yaml`. Only a note for a project below its repository's root, where
 * neither the paths nor the file would be the ones a setup reads, and for one opened through a link,
 * which Git's answer can't be told from.
 */
export function VmSetupProjectFile({ project, setup, onAdd, onClear }: VmSetupProjectFileProps) {
  const { environmentId, workspaceRoot } = project;
  const status = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId, input: { cwd: workspaceRoot, includeRemote: false } }),
  );
  const root = status.data?.workingTree.rootPath;
  if (root === undefined) return null;
  const folder = normalizeProjectPathForComparison(workspaceRoot);
  const repository = normalizeProjectPathForComparison(root);
  if (folder !== repository) {
    return folder.startsWith(`${repository}/`) ? (
      <p className="text-xs text-muted-foreground">
        <T>
          This project is a folder in the repository at <Var>{root}</Var>. The paths above count
          from there, and <code>.f10code.yaml</code> belongs there too, so it can't be written from
          here.
        </T>
      </p>
    ) : (
      <p className="text-xs text-muted-foreground">
        <T>
          This project's folder is a link, and its repository is at <Var>{root}</Var>. For
          suggestions and to write <code>.f10code.yaml</code>, add that folder as the project.
        </T>
      </p>
    );
  }
  return (
    <RepositorySetup
      project={project}
      setup={setup}
      hasRemote={status.data?.hasPrimaryRemote === true}
      onAdd={onAdd}
      onClear={onClear}
    />
  );
}

function RepositorySetup({
  project,
  setup,
  hasRemote,
  onAdd,
  onClear,
}: VmSetupProjectFileProps & { readonly hasRemote: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, workspaceRoot } = project;
  const entries = useProjectEntriesQuery(environmentId, workspaceRoot, "").data?.entries ?? [];
  const names = new Set(entries.filter(({ ignored }) => ignored !== true).map(({ path }) => path));
  const { data: file } = useProjectFileQuery(environmentId, workspaceRoot, F10_PROJECT_FILE_NAME);
  const inFile = file === null ? undefined : parseF10ProjectFile(file.contents);
  const fileRun =
    inFile !== undefined && Result.isSuccess(inFile) ? (inFile.success.vmSetup?.run ?? "") : "";
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<VmSetupFileDraft | null>(null);

  const write = async (next: VmSetup, fromFields: boolean) => {
    const read = await readProjectFile(environmentId, workspaceRoot, F10_PROJECT_FILE_NAME);
    if (read._tag === "Success" && read.value.readOnly !== true) {
      setDraft({
        before: read.value.exists === false ? null : read.value.contents,
        setup: next,
        fromFields,
      });
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Couldn't read .f10code.yaml`,
      description:
        read._tag === "Success"
          ? gt`It is a link to a file outside of the project's folder.`
          : (thrownErrorMessage(squashAtomCommandFailure(read), m) ?? undefined),
    });
  };
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    void work().finally(() => setBusy(false));
  };

  return (
    <>
      {inFile !== undefined && Result.isFailure(inFile) ? (
        <p role="alert" className="text-xs text-destructive">
          <T>
            The project folder's <code>.f10code.yaml</code> has an error. New VM threads can't start
            from a commit with it. <Var>{inFile.failure}</Var>
          </T>
        </p>
      ) : null}
      {vmSetupTools(names).map((tool) => (
        <ToolSuggestion
          key={tool}
          tool={tool}
          project={project}
          names={names}
          done={
            setup !== undefined && fillsVmSetupCache(tool, setup.run)
              ? "fields"
              : fillsVmSetupCache(tool, fileRun)
                ? "file"
                : null
          }
          canManage={onAdd !== null}
          busy={busy}
          onAdd={setup === undefined ? null : onAdd}
          onWrite={canWrite ? (added) => run(() => write(added, false)) : null}
        />
      ))}
      {canWrite && setup !== undefined && setup.run !== "" ? (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">
            <T>Keep this setup in the repository, so everyone who works on it gets the same.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => run(() => write(setup, true))}
          >
            <T>Write to .f10code.yaml…</T>
          </Button>
        </div>
      ) : null}
      {draft === null ? null : (
        <Suspense fallback={null}>
          <VmSetupFileDialog
            environmentId={environmentId}
            workspaceRoot={workspaceRoot}
            hasRemote={hasRemote}
            draft={draft}
            onClearFields={draft.fromFields ? onClear : null}
            onClose={() => setDraft(null)}
          />
        </Suspense>
      )}
    </>
  );
}

function ToolSuggestion({
  tool,
  project: { environmentId, workspaceRoot },
  names,
  done,
  canManage,
  busy,
  onAdd,
  onWrite,
}: {
  tool: VmSetupTool;
  project: SidebarProjectGroupMember;
  names: ReadonlySet<string>;
  /** Where commands for the tool already are. */
  done: "fields" | "file" | null;
  canManage: boolean;
  busy: boolean;
  onAdd: ((added: VmSetup) => void) | null;
  onWrite: ((added: VmSetup) => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowlist = useScopedSettings((settings) => settings.vmNetworkAllowlist);
  const updateSettings = useUpdateScopedSettings();
  const [used, setUsed] = useState(false);
  const lockfile = vmSetupLockfile(tool);
  const [, versionFile = null] = vmSetupSuggestionReads(tool, names);
  const lock = useProjectFileQuery(environmentId, workspaceRoot, lockfile);
  const version = useProjectFileQuery(
    environmentId,
    workspaceRoot,
    versionFile,
    versionFile !== null,
  );
  const error = lock.error ?? version.error;
  const ready = lock.data !== null && (versionFile === null || version.data !== null);
  const suggestion =
    error === null && ready
      ? vmSetupSuggestion(
          tool,
          names,
          new Map([
            [lockfile, lock.data?.contents ?? ""],
            ...(versionFile === null ? [] : [[versionFile, version.data?.contents ?? ""] as const]),
          ]),
          APT_HOST,
        )
      : null;
  const missing = suggestion === null ? [] : missingVmHosts(allowlist, suggestion.hosts);
  if (done !== null && missing.length === 0 && !used) return null;
  const incomplete = lock.data?.truncated === true || version.data?.truncated === true;
  return (
    <div
      role="group"
      aria-label={gt`Suggestion for ${{ tool: lockfile }}`}
      className="flex flex-col gap-3 rounded-lg border border-border/60 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64 space-y-1">
          <p className="text-sm font-medium">
            <T>
              Found <Var>{lockfile}</Var>
            </T>
          </p>
          <p role="status" className="text-xs text-muted-foreground">
            {done === "fields"
              ? gt`The fields above have commands for it. You can change them there.`
              : done === "file"
                ? gt`The project folder's .f10code.yaml has commands for it.`
                : {
                    pnpm: gt`Installs pnpm and fills its store with the packages in this file, so installs in threads don't download them.`,
                    cargo: gt`Installs Rust and a C compiler, and downloads the crates in this file, so builds in threads don't.`,
                    uv: gt`Installs a Python that this file's packages support, and downloads the packages, so uv sync in threads doesn't.`,
                  }[tool]}
          </p>
          {error === null ? null : (
            <p role="alert" className="text-xs text-destructive">
              <T>
                Couldn't read <Var>{lock.error === null ? versionFile : lockfile}</Var>, so there is
                no suggestion. <Var>{error}</Var>
              </T>
            </p>
          )}
          {incomplete ? (
            <p className="text-xs text-warning-foreground">
              <T>
                Only the first part of the file was read, because it is large. Versions or hosts may
                be missing here.
              </T>
            </p>
          ) : null}
        </div>
        {done === null && error === null ? (
          <div className="flex flex-wrap gap-2">
            {onAdd === null ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || suggestion === null}
                onClick={() => {
                  if (suggestion === null) return;
                  setUsed(true);
                  onAdd(suggestion.setup);
                }}
              >
                <T context="button, adds the suggested files and commands to the fields">
                  Add here
                </T>
              </Button>
            )}
            {onWrite === null ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || suggestion === null}
                onClick={() => {
                  if (suggestion === null) return;
                  setUsed(true);
                  onWrite(suggestion.setup);
                }}
              >
                <T>Write to .f10code.yaml…</T>
              </Button>
            )}
          </div>
        ) : null}
      </div>
      {missing.length === 0 ? null : (
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 text-xs">
          <div className="min-w-0 flex-1 basis-64 space-y-1">
            {done === null ? (
              <p className="text-warning-foreground">
                <T>Its commands fail until these hosts are on the network allowlist:</T>
              </p>
            ) : (
              <p className="text-muted-foreground">
                <T>
                  The commands may need these hosts, which aren't on the network allowlist. A setup
                  that fails stops new VM threads from starting.
                </T>
              </p>
            )}
            <ul>
              {missing.map(({ host, download }) => (
                <li key={host}>
                  <span className="font-mono wrap-anywhere">{host}</span>{" "}
                  <span className="text-muted-foreground">{vmReachLabel(download, m)}</span>
                </li>
              ))}
            </ul>
          </div>
          {canManage ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                updateSettings({ vmNetworkAllowlist: allowVmHosts(allowlist, missing) })
              }
            >
              <T>Allow these hosts</T>
            </Button>
          ) : null}
        </div>
      )}
      {suggestion === null || suggestion.unreachable.length === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          <T>
            The file also names hosts that can't be on the allowlist, so VM threads can't download
            from them:{" "}
            <Var>
              <span className="font-mono wrap-anywhere">{suggestion.unreachable.join(", ")}</span>
            </Var>
          </T>
        </p>
      )}
    </div>
  );
}
