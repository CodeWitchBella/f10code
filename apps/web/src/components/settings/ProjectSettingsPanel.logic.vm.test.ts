import { describe, expect, it } from "vite-plus/test";

import { validateProjectsSettingsSearch } from "./ProjectSettingsPanel.logic";

describe("validateProjectsSettingsSearch", () => {
  it("keeps a blocked host for the VM allowlist editor and drops anything else", () => {
    expect(validateProjectsSettingsSearch({})).toEqual({});
    expect(validateProjectsSettingsSearch({ vmAllowHost: " example.org " })).toEqual({
      vmAllowHost: "example.org",
    });
    // Present but unusable overrides a stale value instead of leaving it in the URL state.
    for (const vmAllowHost of ["", 42, "x".repeat(254)]) {
      expect(validateProjectsSettingsSearch({ vmAllowHost })).toEqual({ vmAllowHost: undefined });
    }
  });
});
