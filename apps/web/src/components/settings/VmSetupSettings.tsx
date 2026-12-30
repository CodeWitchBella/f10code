import {
  AuthProvidersManageScope,
  VM_SETUP_MAX_PATTERNS,
  VM_SETUP_SCRIPT_MAX_LENGTH,
  type VmSetup,
  VmSetupPattern,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useRef, useState } from "react";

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

const isPattern = Schema.is(VmSetupPattern);

/**
 * A project's part of its VM setup: the files its commands get, and the commands, which run as root
 * after the repository's own. Stored with the server's settings, never in t3.json: the agent in the
 * VM can edit and push repository files.
 */
export function VmSetupRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments, targets } = useSettingsScope();
  const setup = useScopedSettings((settings) => settings.vmSetup);
  const mixed = useScopedSettingsMixed(["vmSetup"]);
  const updateSettings = useUpdateScopedSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  return (
    <SettingsRow
      {...setting("vm-setup-script")}
      title={gt({ context: "noun, commands that install a project's tools" })`Setup`}
      description={gt`Installs what this project's VM threads need, once for all of them. Runs as root in a VM of its own, with this project's network allowlist, after the vmSetup section of the .f10code.yaml committed on the thread's branch. New VM threads get the result.`}
      serverScoped
      settingKeys={["vmSetup"]}
      writeScope={AuthProvidersManageScope}
      status={readOnlyReason}
      resetAction={
        readOnlyReason === null && (mixed || setup.run !== "" || setup.copy.length > 0) ? (
          <SettingResetButton
            ariaLabel={gt`Clear the VM setup`}
            onClick={() => updateSettings({ vmSetup: { copy: [], run: "" } })}
          />
        ) : null
      }
    >
      <VmSetupFields
        key={`${scopeKey}:${mixed}:${JSON.stringify(setup)}`}
        setup={setup}
        mixed={mixed}
        disabled={readOnlyReason !== null}
        onSave={(vmSetup) => updateSettings({ vmSetup })}
      />
    </SettingsRow>
  );
}

/** Keyed by what is saved, so that a reset also drops an edit that couldn't be saved. */
function VmSetupFields({
  setup,
  mixed,
  disabled,
  onSave,
}: {
  setup: VmSetup;
  mixed: boolean;
  disabled: boolean;
  onSave: (setup: VmSetup) => void;
}) {
  const gt = useGT();
  const copyId = useId();
  const runId = useId();
  const copyRef = useRef<HTMLTextAreaElement>(null);
  const runRef = useRef<HTMLTextAreaElement>(null);
  const edited = useRef(false);
  const [invalidCopy, setInvalidCopy] = useState(false);
  const saved = mixed ? { copy: [], run: "" } : setup;

  /** Both at once: they are one setting, and leaving one field must not undo the other. */
  const save = () => {
    if (!edited.current) return;
    const copy = (copyRef.current?.value ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const run = (runRef.current?.value ?? "").trim();
    const invalid = copy.length > VM_SETUP_MAX_PATTERNS || !copy.every((line) => isPattern(line));
    setInvalidCopy(invalid);
    // Files alone would clear the commands of every selected project.
    if (invalid || (mixed && run === "")) return;
    edited.current = false;
    if (mixed || run !== setup.run || copy.join("\n") !== setup.copy.join("\n")) {
      onSave({ copy, run });
    }
  };

  return (
    <div
      className="mt-3 flex max-w-2xl flex-col gap-3 pb-3.5"
      onChange={() => {
        edited.current = true;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) save();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={copyId}>
          <T>Files to copy</T>
        </Label>
        <Textarea
          ref={copyRef}
          id={copyId}
          aria-describedby={`${copyId}-hint`}
          aria-invalid={invalidCopy}
          rows={3}
          spellCheck={false}
          disabled={disabled}
          defaultValue={saved.copy.join("\n")}
          placeholder={"pnpm-lock.yaml\npnpm-workspace.yaml"}
        />
        <p id={`${copyId}-hint`} className="text-xs text-muted-foreground">
          {invalidCopy ? (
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
          ref={runRef}
          id={runId}
          aria-describedby={`${runId}-hint`}
          rows={5}
          spellCheck={false}
          maxLength={VM_SETUP_SCRIPT_MAX_LENGTH}
          disabled={disabled}
          defaultValue={saved.run}
          placeholder={
            mixed
              ? gt`Mixed. Enter commands to apply to all selected targets.`
              : // oxlint-disable-next-line t3code/no-untranslated-copy -- a shell command
                "apt-get update && apt-get install -y build-essential"
          }
        />
        <p id={`${runId}-hint`} className="text-xs text-muted-foreground">
          <T>
            A command that fails stops the setup, as with <code>bash -e</code>.
          </T>
        </p>
      </div>
    </div>
  );
}
