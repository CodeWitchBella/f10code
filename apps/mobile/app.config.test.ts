import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "F10 Code", "f10code", "app.f10code.mobile"],
  ["production", "F10 Code", "f10code", "app.f10code.mobile"],
  ["preview", "F10 Code Preview", "f10code-preview", "app.f10code.mobile.preview"],
  ["development", "F10 Code Dev", "f10code-dev", "app.f10code.mobile.dev"],
])(
  "installs APP_VARIANT=%j as %j beside upstream's app",
  async (value, name, scheme, identifier) => {
    const config = await loadConfig(value);
    expect(config.name).toBe(name);
    expect(config.scheme).toBe(scheme);
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    // No hosted app or update server of upstream's may reach this app.
    expect(config.updates).toEqual({ enabled: false });
    expect(config.owner).toBeUndefined();
    expect(config.extra?.eas?.projectId).toBeUndefined();
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
    // Only the released app is named in the hosts' assetlinks.json; other pages stay in the browser.
    expect(config.android?.intentFilters).toEqual(
      identifier === "app.f10code.mobile"
        ? [
            {
              action: "VIEW",
              autoVerify: true,
              category: ["BROWSABLE", "DEFAULT"],
              data: [
                { scheme: "https", host: "app.f10code.app", path: "/pair" },
                { scheme: "https", host: "nightly.f10code.app", path: "/pair" },
              ],
            },
          ]
        : undefined,
    );
    expect(JSON.stringify(config)).not.toContain("T3 Code");
  },
);
