import { addVmSetup } from "@t3tools/client-runtime/vm-setup-suggestions";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  VM_SETUP_MAX_PATTERNS,
  VM_SETUP_SCRIPT_MAX_LENGTH,
  type VmSetup,
  VmSetupPattern,
} from "@t3tools/contracts/vm";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useId, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentsWithScope } from "../../state/session";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";

const VmSetupProjectFile = lazy(() =>
  import("./VmSetupProjectFile").then((module) => ({ default: module.VmSetupProjectFile })),
);

const NO_SETUP: VmSetup = { copy: [], run: "" };
const isPattern = Schema.is(VmSetupPattern);

/** The fields as typed, until they are saved. */
interface VmSetupDraft {
  readonly copy: string;
  readonly run: string;
}

const draftOf = (setup: VmSetup): VmSetupDraft => ({ copy: setup.copy.join("\n"), run: setup.run });

/** Undefined when a path or pattern can't be saved. */
function setupOf(draft: VmSetupDraft): VmSetup | undefined {
  const copy = draft.copy
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return copy.length <= VM_SETUP_MAX_PATTERNS && copy.every((line) => isPattern(line))
    ? { copy, run: draft.run.trim() }
    : undefined;
}

/**
 * A project's part of its VM setup: the files its commands get, and the commands, which run as root
 * after the repository's own. Stored with the server's settings, never in t3.json: the agent in the
 * VM can edit and push repository files.
 */
export function VmSetupRow() {
  const { targets } = useSettingsScope();
  return (
    <VmSetupEditor
      key={targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",")}
    />
  );
}

function VmSetupEditor() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments, targets } = useSettingsScope();
  const setup = useScopedSettings((settings) => settings.vmSetup);
  const mixed = useScopedSettingsMixed(["vmSetup"]);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  const [draft, setDraft] = useState<VmSetupDraft | null>(null);
  const [invalid, setInvalid] = useState(false);
  const saved = mixed ? NO_SETUP : setup;
  const shown = draft ?? draftOf(saved);

  const [target] = targets;
  const project =
    targets.length === 1 && (scope.kind === "project" || scope.kind === "checkout")
      ? scope.members.find(
          (member) =>
            member.environmentId === target?.environmentId && member.id === target.projectId,
        )
      : undefined;

  const store = (next: VmSetup) => {
    const kept = draftOf(next);
    setDraft(null);
    setInvalid(false);
    updateSettings({ vmSetup: next }, { onFailed: () => setDraft((typed) => typed ?? kept) });
  };
  /** Both at once: they are one setting, and leaving one field must not undo the other. */
  const save = () => {
    if (draft === null) return;
    const next = setupOf(draft);
    setInvalid(next === undefined);
    // Files alone would clear the commands of every selected project.
    if (next === undefined || (mixed && next.run === "")) return;
    if (mixed || next.run !== setup.run || next.copy.join("\n") !== setup.copy.join("\n")) {
      store(next);
    } else {
      setDraft(null);
    }
  };

  /** The suggestion's files are read first, so what is added goes to the fields as they are then. */
  const add = useStableCallback((added: VmSetup) => {
    const current = setupOf(shown);
    setInvalid(current === undefined);
    if (current !== undefined) store(addVmSetup(current, added));
  });

  return (
    <SettingsRow
      {...setting("vm-setup-script")}
      title={gt({ context: "noun, commands that install a project's tools" })`Setup`}
      description={gt`Installs tools and fills package caches for this project's VM threads, once for all of them. It doesn't change their checkouts: to install dependencies there, use an action that runs on creation. Runs as root in a VM of its own, with this project's network allowlist, after the vmSetup section of the .f10code.yaml in the commit a thread starts from.`}
      serverScoped
      settingKeys={["vmSetup"]}
      writeScope={AuthProvidersManageScope}
      status={readOnlyReason}
      resetAction={
        readOnlyReason === null && (mixed || setup.run !== "" || setup.copy.length > 0) ? (
          <SettingResetButton ariaLabel={gt`Clear the VM setup`} onClick={() => store(NO_SETUP)} />
        ) : null
      }
    >
      <div className="mt-3 flex max-w-2xl flex-col gap-4 pb-3.5">
        <VmSetupFields
          draft={shown}
          mixed={mixed}
          invalid={invalid}
          disabled={readOnlyReason !== null}
          onChange={setDraft}
          onLeave={save}
        />
        {project === undefined ? null : (
          <Suspense fallback={null}>
            <VmSetupProjectFile
              project={project}
              setup={setupOf(shown)}
              onAdd={readOnlyReason === null ? add : null}
              onClear={readOnlyReason === null ? () => store(NO_SETUP) : null}
            />
          </Suspense>
        )}
      </div>
    </SettingsRow>
  );
}

function VmSetupFields({
  draft,
  mixed,
  invalid,
  disabled,
  onChange,
  onLeave,
}: {
  draft: VmSetupDraft;
  mixed: boolean;
  invalid: boolean;
  disabled: boolean;
  onChange: (draft: VmSetupDraft) => void;
  onLeave: () => void;
}) {
  const gt = useGT();
  const copyId = useId();
  const runId = useId();
  const withoutCommands = draft.copy.trim() !== "" && draft.run.trim() === "";

  return (
    <div
      className="flex flex-col gap-3"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onLeave();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={copyId}>
          <T>Files to copy</T>
        </Label>
        <Textarea
          id={copyId}
          aria-describedby={`${copyId}-hint`}
          aria-invalid={invalid}
          rows={3}
          spellCheck={false}
          disabled={disabled}
          value={draft.copy}
          onChange={(event) => onChange({ ...draft, copy: event.target.value })}
          placeholder={"pnpm-lock.yaml\npnpm-workspace.yaml"}
        />
        <p id={`${copyId}-hint`} className="text-xs text-muted-foreground">
          {invalid ? (
            <T>
              Not saved. Name at most <Var>{VM_SETUP_MAX_PATTERNS}</Var> paths or patterns, each
              from the repository's root and without . or .. as a folder.
            </T>
          ) : (
            <T>
              One path or pattern per line, such as <code>**/Cargo.toml</code>, or{" "}
              <code>packages/**</code> for all of a folder. The commands start in a folder with only
              these files. When one changes, the setup runs again.
            </T>
          )}
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={runId}>
          <T>Commands</T>
        </Label>
        <Textarea
          id={runId}
          aria-describedby={`${runId}-hint`}
          rows={5}
          spellCheck={false}
          maxLength={VM_SETUP_SCRIPT_MAX_LENGTH}
          disabled={disabled}
          value={draft.run}
          onChange={(event) => onChange({ ...draft, run: event.target.value })}
          placeholder={
            mixed
              ? gt`Mixed. Enter commands to apply to all selected targets.`
              : // oxlint-disable-next-line t3code/no-untranslated-copy -- a shell command
                "apt-get update && apt-get install -y build-essential"
          }
        />
        <p id={`${runId}-hint`} className="text-xs text-muted-foreground">
          {withoutCommands ? (
            <span className="text-warning-foreground">
              {mixed ? (
                <T>Not saved. Files to copy do nothing without commands.</T>
              ) : (
                <T>Files to copy do nothing without commands.</T>
              )}
            </span>
          ) : (
            <T>
              A command that fails stops the setup, as with <code>bash -e</code>.
            </T>
          )}
        </p>
      </div>
    </div>
  );
}
