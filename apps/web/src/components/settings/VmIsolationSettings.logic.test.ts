import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VmAvailability } from "@t3tools/contracts/vm";
import { validateVmAllowlistEntry } from "@t3tools/client-runtime/vm-access";
import { describe, expect, it } from "vite-plus/test";

import {
  offersVmIsolation,
  vmSettingsForcedBySandbox,
  vmSettingsReadOnlyReason,
} from "./VmIsolationSettings.logic";

describe("offersVmIsolation", () => {
  it.each([
    [undefined, false],
    [{ available: false, reason: "unsupported-platform" }, true],
    [{ available: false, reason: "kvm-unavailable", detail: "/dev/kvm" }, true],
    [{ available: false, reason: "rootfs-missing" }, true],
    [{ available: true }, true],
  ] satisfies ReadonlyArray<readonly [VmAvailability | undefined, boolean]>)(
    "for %j is %s",
    (availability, offered) => {
      expect(offersVmIsolation(availability)).toBe(offered);
    },
  );
});

describe("vmSettingsForcedBySandbox", () => {
  const server = (sandboxMode: boolean, vm = true) => ({
    serverConfig: {
      ...(sandboxMode ? { sandboxMode: true as const } : {}),
      vmAvailability: vm
        ? { available: true }
        : { available: false, reason: "unsupported-platform" as const },
    },
  });

  it.each([
    ["no server", [], false],
    ["a host server", [server(false)], false],
    ["only sandboxed servers", [server(true), server(true)], true],
    ["a host server beside a sandboxed one", [server(true), server(false)], false],
    // A server that can never run a VM has no VM switches to keep.
    ["a sandboxed server beside one without VMs", [server(true), server(false, false)], true],
  ])("is %s", (_name, environments, forced) => {
    expect(vmSettingsForcedBySandbox(environments)).toBe(forced);
  });
});

describe("validateVmAllowlistEntry", () => {
  const entries = [{ entry: "registry.npmjs.org" }, { entry: "*.example.com" }];

  it.each([
    ["registry.yarnpkg.com", "registry.yarnpkg.com"],
    // As a blocked-request notice passes it, or as typed.
    ["  PyPI.org. ", "pypi.org"],
    ["*.githubusercontent.com", "*.githubusercontent.com"],
    // The apex is not below its own wildcard.
    ["example.com", "example.com"],
  ])("adds %j as %j", (input, entry) => {
    expect(validateVmAllowlistEntry(input, entries)).toEqual({ entry, error: null });
  });

  it("has nothing to add or report for an empty draft", () => {
    expect(validateVmAllowlistEntry("   ", entries)).toEqual({ entry: null, error: null });
  });

  it.each([
    ["registry.npmjs.org", "Already on the allowlist."],
    ["api.example.com", "Already allowed by *.example.com."],
    ["*.cdn.example.com", "Already allowed by *.example.com."],
    ["github.com:22", "Leave out the port. VM threads reach allowed hosts on port 443 only."],
    ["140.82.112.3", "Use a host name. VM threads can't reach IP addresses."],
    ["[2606:4700::1111]", "Use a host name. VM threads can't reach IP addresses."],
    ["git.t3.internal", "T3 Code's own VM hosts can't be added."],
    ["*.t3.internal", "T3 Code's own VM hosts can't be added."],
    [
      "localhost",
      "Enter a host name such as registry.npmjs.org, or *.example.com for every name below example.com.",
    ],
    [
      "*.com",
      "Enter a host name such as registry.npmjs.org, or *.example.com for every name below example.com.",
    ],
    [
      "https://github.com/org/repo",
      "Enter a host name such as registry.npmjs.org, or *.example.com for every name below example.com.",
    ],
  ])("refuses %j: %s", (input, error) => {
    expect(validateVmAllowlistEntry(input, entries)).toEqual({ entry: null, error });
  });

  it("takes an entry below a wildcard only when it changes something", () => {
    const npm = { registry: "npm" };
    const rows = [...entries, { entry: "*.npm.example.org", download: npm }];
    const check = (draft: string, download?: { registry?: string; audit?: false }) =>
      validateVmAllowlistEntry(draft, rows, undefined, download);
    expect(check("api.example.com", {})).toEqual({ entry: "api.example.com", error: null });
    expect(check("a.npm.example.org", {})).toEqual({ entry: "a.npm.example.org", error: null });
    expect(check("a.npm.example.org", npm).error).toBe("Already allowed by *.npm.example.org.");
    expect(check("a.npm.example.org")).toEqual({ entry: "a.npm.example.org", error: null });
    expect(check("*.npm.example.org").error).toBe("Already on the allowlist.");
    expect(check("registry.npmjs.org", npm).error).toBe("Already on the allowlist.");
  });

  it("refuses a 201st host", () => {
    const full = Array.from({ length: 200 }, (_, index) => ({
      entry: `host-${index}.example.org`,
    }));
    expect(validateVmAllowlistEntry("pypi.org", full)).toEqual({
      entry: null,
      error: "The allowlist holds up to 200 hosts.",
    });
  });
});

describe("vmSettingsReadOnlyReason", () => {
  const laptop = { environmentId: EnvironmentId.make("laptop"), label: "Laptop" };
  const server = { environmentId: EnvironmentId.make("server"), label: "Build server" };

  it("allows changes where every selected environment lets this connection manage providers", () => {
    expect(
      vmSettingsReadOnlyReason(
        [laptop, server],
        new Set([laptop, server].map((e) => e.environmentId)),
      ),
    ).toBeNull();
  });

  it("names the environments where this connection can't change VM settings", () => {
    expect(vmSettingsReadOnlyReason([laptop, server], new Set([laptop.environmentId]))).toBe(
      "This connection lacks permission to change VM settings on Build server.",
    );
  });

  it("is read-only with nothing connected", () => {
    expect(vmSettingsReadOnlyReason([], new Set())).toBe(
      "Connect an environment to change VM settings.",
    );
  });
});
