import { useGT } from "gt-react";

import { BranchNamingSettings } from "./BranchNamingSettings";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { WorktreeCleanupSection } from "./StorageSettings";

export function WorktreesSettingsPanel() {
  const gt = useGT();

  return (
    <SettingsPageContainer>
      <SettingsSection id="worktree-branches" title={gt`New branches`}>
        <BranchNamingSettings />
      </SettingsSection>
      <WorktreeCleanupSection />
    </SettingsPageContainer>
  );
}
