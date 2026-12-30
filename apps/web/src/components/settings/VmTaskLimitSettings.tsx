import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  VM_MAX_RUNNING_TASKS,
  VM_MAX_TASK_DEPTH,
  VM_MAX_TASK_STARTS_PER_HOUR,
  VM_MAX_TASK_VMS,
} from "@t3tools/contracts/vm";
import { automaticVmRunningTasks } from "@t3tools/shared/vmAccess";
import { useGT } from "gt-react";

import { IntegerSettingField } from "./IntegerSettingField";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** How much the agents in a VM may delegate, on the environment's page and a project's. */
export function VmTaskLimitRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const ofProject = scope.kind === "project" || scope.kind === "checkout";
  const running = useScopedSettings((settings) => settings.vmRunningTasks);
  const automatic = useScopedSettings((settings) => automaticVmRunningTasks(settings.vm.memoryMib));
  const startsPerHour = useScopedSettings((settings) => settings.vmTaskStartsPerHour);
  const depth = useScopedSettings((settings) => settings.vmTaskDepth);
  const vms = useScopedSettings((settings) => settings.vmTaskVms);
  const updateSettings = useUpdateScopedSettings();

  return (
    <>
      <SettingsRow
        {...setting(ofProject ? "vm-running-tasks" : "vm-default-running-tasks")}
        title={gt`Tasks at once`}
        description={gt`How many tasks that work in their parent's VM may run at the same time. They share its memory, which sets the automatic number. Applies to the next task.`}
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
        {...setting(ofProject ? "vm-task-vms" : "vm-default-task-vms")}
        title={gt`Tasks in new VMs at once`}
        description={gt`How many tasks with a VM of their own may run at the same time. Each VM takes memory and disk space of its own. At 0, agents can't start one.`}
        serverScoped
        settingKeys={["vmTaskVms"]}
        writeScope={AuthProvidersManageScope}
        resetAction={
          vms === DEFAULT_SERVER_SETTINGS.vmTaskVms ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset tasks in new VMs at once to default`}
              onClick={() => updateSettings({ vmTaskVms: DEFAULT_SERVER_SETTINGS.vmTaskVms })}
            />
          )
        }
        control={
          <div className="flex items-center gap-2">
            <IntegerSettingField
              labels={{
                decrease: gt`Decrease tasks in new VMs at once`,
                input: gt`Tasks in new VMs at once`,
                increase: gt`Increase tasks in new VMs at once`,
              }}
              value={vms}
              min={0}
              max={VM_MAX_TASK_VMS}
              step={1}
              onCommit={(vmTaskVms, options) => updateSettings({ vmTaskVms }, options)}
            />
            <span className="text-xs text-muted-foreground">{gt`tasks`}</span>
          </div>
        }
      />
      <SettingsRow
        {...setting(ofProject ? "vm-task-starts" : "vm-default-task-starts")}
        title={gt`Task starts per hour`}
        description={gt`How many tasks and follow-up messages the agents in a VM may start within an hour, together with those in the VMs made for their tasks.`}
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
