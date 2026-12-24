import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";
import { updateRequestHeaders } from "./update-headers";

vi.mock("expo-updates", () => ({
  isEnabled: true,
  channel: null,
  isEmergencyLaunch: false,
  setUpdateRequestHeadersOverride: vi.fn(),
  checkForUpdateAsync: vi.fn(),
  fetchUpdateAsync: vi.fn(),
  reloadAsync: vi.fn(),
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: null } }));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

function makeUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return {
    isEnabled: true,
    channel: "stable",
    isEmergencyLaunch: false,
    setUpdateRequestHeadersOverride: vi.fn(),
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: false,
      isRollBackToEmbedded: false,
    })),
    fetchUpdateAsync: vi.fn(async () => ({
      isNew: true,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: vi.fn(async () => {}),
    ...overrides,
  };
}

function makeUpdateEnvironment(overrides: Partial<AppUpdateEnvironment> = {}): {
  readonly backgroundCallbacks: Array<() => void>;
  readonly environment: AppUpdateEnvironment;
  readonly foregroundStayCallbacks: Array<() => void>;
} {
  const backgroundCallbacks: Array<() => void> = [];
  const foregroundStayCallbacks: Array<() => void> = [];
  return {
    backgroundCallbacks,
    foregroundStayCallbacks,
    environment: {
      loadTrack: vi.fn(async () => null),
      confirmInstallNow: vi.fn(async () => true),
      flushPendingWrites: vi.fn(async () => {}),
      isSafeToRestartInBackground: vi.fn(async () => true),
      onNextBackground: vi.fn((apply: () => void, _includeCurrent: boolean) => {
        backgroundCallbacks.push(apply);
      }),
      onForegroundStay: vi.fn((apply: () => void) => {
        foregroundStayCallbacks.push(apply);
      }),
      ...overrides,
    },
  };
}

function makeAvailableUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return makeUpdateClient({
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: true,
      isRollBackToEmbedded: false,
    })),
    ...overrides,
  });
}

describe("runAppUpdateCheck", () => {
  it("flushes pending writes before restarting", async () => {
    const client = makeAvailableUpdateClient();
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
    });

    const flushOrder = vi.mocked(environment.flushPendingWrites).mock.invocationCallOrder[0]!;
    const reloadOrder = vi.mocked(client.reloadAsync).mock.invocationCallOrder[0]!;
    expect(flushOrder).toBeLessThan(reloadOrder);
  });

  it("restarts into an already-downloaded update when the user asks to install", async () => {
    const client = makeUpdateClient();
    const { environment } = makeUpdateEnvironment();
    const deferral = createAppUpdateDeferral();
    deferral.pendingInstall = true;

    await runAppUpdateCheck({ applyMode: "immediate", client, deferral, environment });

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("restarts into the embedded bundle for a rollback directive", async () => {
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(async () => ({
        isAvailable: false,
        isRollBackToEmbedded: true,
      })),
      fetchUpdateAsync: vi.fn(async () => ({
        isNew: false,
        isRollBackToEmbedded: true,
      })),
    });
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral(), environment });

    expect(client.fetchUpdateAsync).toHaveBeenCalledOnce();
    expect(environment.confirmInstallNow).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping launch and manual checks", async () => {
    let resolveCheck!: (result: {
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }) => void;
    const checkResult = new Promise<{
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }>((resolve) => {
      resolveCheck = resolve;
    });
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(() => checkResult),
    });
    const manualStates: AppUpdateCheckState[] = [];

    const launchCheck = runAppUpdateCheck({ client });
    const manualCheck = runAppUpdateCheck({
      client,
      onStateChange: (state) => manualStates.push(state),
    });

    await vi.waitFor(() => expect(client.checkForUpdateAsync).toHaveBeenCalledOnce());
    expect(manualStates).toEqual(["checking"]);

    resolveCheck({
      isAvailable: false,
      isRollBackToEmbedded: false,
    });
    await Promise.all([launchCheck, manualCheck]);

    expect(manualStates).toEqual(["checking", "current"]);

    await runAppUpdateCheck({ client });
    expect(client.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

describe("update tracks", () => {
  const NIGHTLY = updateRequestHeaders("nightly");
  const failed = async () => {
    throw new Error("offline");
  };
  const missing = async () => {
    throw new Error(
      "Failed to check for update: Failed to download remote update: Remote update request not successful: HTTP 404: <html>404 Not Found</html>",
    );
  };
  const none = async () => ({ isAvailable: false, isRollBackToEmbedded: false });
  const found = async () => ({ isAvailable: true, isRollBackToEmbedded: false });

  // A Nightly header left behind without a downloaded Nightly update makes the next cold start
  // fail to find anything to launch.
  it.each([
    {
      name: "keeps Nightly once downloaded",
      from: "stable",
      to: "nightly",
      check: found,
      headers: [NIGHTLY],
      reloads: 1,
    },
    {
      name: "undoes Nightly when offline",
      from: "stable",
      to: "nightly",
      check: failed,
      headers: [NIGHTLY, null],
      reloads: 0,
    },
    {
      name: "undoes Nightly when it has no update",
      from: "stable",
      to: "nightly",
      check: none,
      headers: [NIGHTLY, null],
      reloads: 0,
    },
    {
      name: "undoes Nightly when nothing is published for this APK",
      from: "stable",
      to: "nightly",
      check: missing,
      headers: [NIGHTLY, null],
      reloads: 0,
    },
    {
      name: "goes back to Stable's JS in the APK when Stable has nothing published",
      from: "nightly",
      to: "latest",
      check: missing,
      headers: [null],
      reloads: 1,
    },
    {
      name: "goes back to Stable's JS in the APK",
      from: "nightly",
      to: "latest",
      check: none,
      headers: [null],
      reloads: 1,
    },
    {
      name: "stays on Nightly when offline",
      from: "nightly",
      to: "latest",
      check: failed,
      headers: [null, NIGHTLY],
      reloads: 0,
    },
  ] as const)("$name", async ({ from, to, check, headers, reloads }) => {
    const client = makeUpdateClient({ channel: from, checkForUpdateAsync: check });
    const { environment } = makeUpdateEnvironment({ loadTrack: async () => to });

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
    });

    expect(vi.mocked(client.setUpdateRequestHeadersOverride).mock.calls).toEqual(
      headers.map((header) => [header]),
    );
    expect(client.reloadAsync).toHaveBeenCalledTimes(reloads);
  });
});

describe("a missing or uninstallable update", () => {
  const check = async (client: AppUpdateClient) => {
    const states: AppUpdateCheckState[] = [];
    const onFailure = vi.fn();
    const { environment } = makeUpdateEnvironment({ loadTrack: async () => "nightly" });
    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
      onFailure,
      onStateChange: (state) => states.push(state),
    });
    expect(onFailure).not.toHaveBeenCalled();
    return states.at(-1);
  };

  it("is up to date when the host has no update for this APK", async () => {
    const client = makeUpdateClient({
      checkForUpdateAsync: async () => {
        throw new Error("Remote update request not successful: HTTP 404: Not Found");
      },
    });
    expect(await check(client)).toBe("current");
  });

  it("asks to reopen the app after an emergency launch, and keeps Nightly for it", async () => {
    const client = makeAvailableUpdateClient({ channel: "nightly", isEmergencyLaunch: true });
    expect(await check(client)).toBe("reopen");
    expect(client.reloadAsync).not.toHaveBeenCalled();
    expect(client.setUpdateRequestHeadersOverride).not.toHaveBeenCalled();
  });
});

describe("installAppUpdateChecks", () => {
  it("checks once at launch and stops listening for foregrounds when disposed", async () => {
    const remove = vi.fn();
    vi.mocked(AppState.addEventListener).mockReturnValueOnce({ remove });
    const client = makeUpdateClient();

    const dispose = installAppUpdateChecks(client);
    await vi.waitFor(() => expect(client.checkForUpdateAsync).toHaveBeenCalledOnce());
    dispose();

    expect(remove).toHaveBeenCalledOnce();
  });
});
