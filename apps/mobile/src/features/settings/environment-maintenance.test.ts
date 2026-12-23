import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { canMaintainEnvironment, findEnvironmentUpdate } from "./environment-maintenance";

afterEach(() => vi.unstubAllGlobals());

describe("environment maintenance access", () => {
  it("requires a connected authenticated session with operate permission", () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    };
    expect(canMaintainEnvironment(session, true)).toBe(true);
    expect(canMaintainEnvironment(session, false)).toBe(false);
    expect(canMaintainEnvironment({ ...session, authenticated: false }, true)).toBe(false);
    expect(canMaintainEnvironment({ ...session, scopes: [] }, true)).toBe(false);
    const { scopes: _, ...legacy } = session;
    expect(canMaintainEnvironment(legacy, true)).toBe(false);
    expect(canMaintainEnvironment(null, true)).toBe(false);
  });

  it.each([
    { permissions: ["environment:maintain"], expected: true },
    { permissions: ["providers:manage"], expected: false },
  ] as const)(
    "honors exact permissions over legacy scopes: $permissions",
    ({ permissions, expected }) => {
      expect(
        canMaintainEnvironment(
          {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "session",
              serverUpdateScope: "environment:maintain",
            },
            scopes: ["orchestration:operate"],
            permissions,
          },
          true,
        ),
      ).toBe(expected);
    },
  );
});

describe("environment release checks", () => {
  const signal = new AbortController().signal;

  it("offers only F10 Code releases on the server's own track", async () => {
    const feeds: Record<string, string> = {
      "https://dl.f10code.app/releases/latest-linux.yml": "version: 0.1.16-f10.2\n",
      "https://dl.f10code.app/releases/nightly-linux.yml": "version: 0.1.16-nightly.20261223.940\n",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) => new Response(feeds[url] ?? null, { status: feeds[url] ? 200 : 404 }),
      ),
    );
    expect(await findEnvironmentUpdate("0.1.16-nightly.20261222.930", signal)).toBe(
      "0.1.16-nightly.20261223.940",
    );
    expect(await findEnvironmentUpdate("0.1.16-nightly.20261223.940", signal)).toBeNull();
    expect(await findEnvironmentUpdate("0.1.16-f10.1", signal)).toBe("0.1.16-f10.2");
    delete feeds["https://dl.f10code.app/releases/latest-linux.yml"];
    await expect(findEnvironmentUpdate("0.1.16-f10.1", signal)).rejects.toThrow(
      "No stable release",
    );
  });
});
