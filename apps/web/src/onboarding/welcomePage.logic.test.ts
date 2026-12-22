import {
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupWelcomeAgents, welcomeOffersPhone } from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;
const none = () => false;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have these ready; they must not count as set-up agents.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
        {
          ...provider("ReplayVm", { driver: ProviderDriverKind.make("claudeAgent") }),
          instanceId: ProviderInstanceId.make("vmReplay"),
        },
      ],
      undefined,
      nameOf,
      allowAll,
      none,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay", "ReplayVm"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
      none,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });

  it("keeps agents the server cannot run out of every other group", () => {
    const claude = provider("Claude", { driver: ProviderDriverKind.make("claudeAgent") });
    const codex = (name: string, id: string) =>
      provider(name, {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make(id),
      });
    const groups = groupWelcomeAgents(
      [
        codex("Codex_Work", "codex-work"),
        codex("Codex", "codex"),
        // Still being checked, which must not keep the page checking.
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        provider("Goose", { driver: ProviderDriverKind.make("acpRegistry") }),
        provider("Pi"),
        claude,
      ],
      undefined,
      nameOf,
      (entry) => entry === claude,
      // An administrator's policy hides Pi, so it is neither allowed nor unsupported.
      (entry) => entry !== claude && entry.driver !== "pi",
    );

    expect(names(groups.unsupported)).toEqual(["Codex", "Cursor"]);
    expect(names([...groups.firstClass, ...groups.found, ...groups.available])).toEqual(["Claude"]);
    expect(groups.readyCount).toBe(1);
    expect(groups.checking).toBe(false);
  });
});

describe("welcomeOffersPhone", () => {
  const policy = (limits: NonNullable<ManagedPolicySummary["limits"]>): ManagedPolicySummary => ({
    organization: "Acme",
    lockedSettings: [],
    limits,
  });

  it.each([
    { name: "this computer, with access to its links", offered: true },
    { name: "another computer", isPrimary: false, offered: false },
    { name: "no access to pairing links", canPair: false, offered: false },
    {
      name: "a policy against other devices",
      policy: policy({ clients: ["desktop"] }),
      offered: false,
    },
  ])("$name: $offered", ({ offered, isPrimary = true, canPair = true, policy }) => {
    expect(welcomeOffersPhone({ isPrimary, canPair, policy })).toBe(offered);
  });
});
