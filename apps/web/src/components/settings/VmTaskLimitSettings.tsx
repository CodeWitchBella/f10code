import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  VM_MAX_RUNNING_TASKS,
  VM_MAX_TASK_DEPTH,
  VM_MAX_TASK_STARTS_PER_HOUR,
} from "@t3tools/contracts";
import { automaticVmRunningTasks } from "@t3tools/shared/vmAccess";
import { useGT } from "gt-react";

import { IntegerSettingField } from "./IntegerSettingField";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** How much the agents in one VM may delegate, on the environment's page and a project's. */
export function VmTaskLimitRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const ofProject = scope.kind === "project" || scope.kind === "checkout";
  const running = useScopedSettings((settings) => settings.vmRunningTasks);
  const automatic = useScopedSettings((settings) => automaticVmRunningTasks(settings.vm.memoryMib));
  const startsPerHour = useScopedSettings((settings) => settings.vmTaskStartsPerHour);
  const depth = useScopedSettings((settings) => settings.vmTaskDepth);
  const updateSettings = useUpdateScopedSettings();

  return (
    <>
      <SettingsRow
        {...setting(ofProject ? "vm-running-tasks" : "vm-default-running-tasks")}
        title={gt`Tasks at once`}
        description={gt`How many delegated tasks may run in one VM at the same time. They share its memory, which sets the automatic number. Applies to the next task.`}
        serverScoped
        settingKeys={["vmRunningTasks"]}
        writeScope={AuthProvidersManageScope}
        resetAction={
          running === null ? null : (
            <SettingResetButton
              ariaLabel={gt`Set tasks at once to automatic`}
              onClick={() => updateSettings({ vmRunningTasks: null })}
            />
          )
        }
        control={
          <div className="flex items-center gap-2">
            <IntegerSettingField
              labels={{
                decrease: gt`Decrease tasks at once`,
                input: gt`Tasks at once in a VM`,
                increase: gt`Increase tasks at once`,
              }}
              value={running ?? automatic}
              min={1}
              max={VM_MAX_RUNNING_TASKS}
              step={1}
              onCommit={(vmRunningTasks, options) => updateSettings({ vmRunningTasks }, options)}
            />
            <span className="text-xs text-muted-foreground">
              {running === null
                ? gt({ context: "a number the app chose by itself" })`automatic`
                : gt`tasks`}
            </span>
          </div>
        }
      />
      <SettingsRow
        {...setting(ofProject ? "vm-task-starts" : "vm-default-task-starts")}
        title={gt`Task starts per hour`}
        description={gt`How many tasks and follow-up messages the agents in one VM may start within an hour, all of them together.`}
        serverScoped
        settingKeys={["vmTaskStartsPerHour"]}
        writeScope={AuthProvidersManageScope}
        resetAction={
          startsPerHour === DEFAULT_SERVER_SETTINGS.vmTaskStartsPerHour ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset task starts per hour to default`}
              onClick={() =>
                updateSettings({ vmTaskStartsPerHour: DEFAULT_SERVER_SETTINGS.vmTaskStartsPerHour })
              }
            />
          )
        }
        control={
          <div className="flex items-center gap-2">
            <IntegerSettingField
              labels={{
                decrease: gt`Decrease task starts per hour`,
                input: gt`Task starts per hour in a VM`,
                increase: gt`Increase task starts per hour`,
              }}
              value={startsPerHour}
              min={1}
              max={VM_MAX_TASK_STARTS_PER_HOUR}
              step={5}
              onCommit={(vmTaskStartsPerHour, options) =>
                updateSettings({ vmTaskStartsPerHour }, options)
              }
            />
            <span className="text-xs text-muted-foreground">{gt`per hour`}</span>
          </div>
        }
      />
      <SettingsRow
        {...setting(ofProject ? "vm-task-depth" : "vm-default-task-depth")}
        title={gt`Task depth`}
        description={gt`How many levels deep tasks go. At 1, a delegated task starts none of its own.`}
        serverScoped
        settingKeys={["vmTaskDepth"]}
        writeScope={AuthProvidersManageScope}
        resetAction={
          depth === DEFAULT_SERVER_SETTINGS.vmTaskDepth ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset task depth to default`}
              onClick={() => updateSettings({ vmTaskDepth: DEFAULT_SERVER_SETTINGS.vmTaskDepth })}
            />
          )
        }
        control={
          <div className="flex items-center gap-2">
            <IntegerSettingField
              labels={{
                decrease: gt`Decrease task depth`,
                input: gt`Task depth in a VM`,
                increase: gt`Increase task depth`,
              }}
              value={depth}
              min={1}
              max={VM_MAX_TASK_DEPTH}
              step={1}
              onCommit={(vmTaskDepth, options) => updateSettings({ vmTaskDepth }, options)}
            />
            <span className="text-xs text-muted-foreground">{gt`levels`}</span>
          </div>
        }
      />
    </>
  );
}
