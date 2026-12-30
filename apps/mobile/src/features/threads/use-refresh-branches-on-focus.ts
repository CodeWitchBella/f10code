import { RegistryContext } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useContext } from "react";

import { vcsEnvironment } from "../../state/vcs";

export function useRefreshBranchesOnFocus(
  environmentId: EnvironmentId | undefined,
  cwd: string | null | undefined,
  /** `vm` asks the remote for its branches; `folder` reads the checkout again. */
  source: "vm" | "folder",
) {
  const registry = useContext(RegistryContext);
  useFocusEffect(
    useCallback(() => {
      if (environmentId === undefined || !cwd) return;
      const target = { environmentId, input: { cwd } };
      void (source === "vm"
        ? runAtomCommand(registry, vcsEnvironment.refreshVmBranches, target, {
            reportFailure: false,
          })
        : runAtomCommand(registry, vcsEnvironment.refreshLocalStatusForPicker, target, {
            reportFailure: false,
          }));
    }, [cwd, environmentId, registry, source]),
  );
}
