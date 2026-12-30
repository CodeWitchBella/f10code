import { describe, expect, it } from "@effect/vitest";

import {
  addVmSetup,
  allowVmHosts,
  missingVmHosts,
  vmSetupSuggestion,
  type VmSetupTool,
} from "./vmSetupSuggestions.ts";

const suggest = (tool: VmSetupTool, files: Readonly<Record<string, string>>) =>
  vmSetupSuggestion(tool, new Set(Object.keys(files)), new Map(Object.entries(files)), "apt.test");

describe("setup suggestions", () => {
  it("puts only a version from the project's files into a script that runs as root", () => {
    const pnpm = (packageManager: string) =>
      suggest("pnpm", {
        "pnpm-lock.yaml": "",
        "package.json": JSON.stringify({ packageManager }),
      }).setup.run.split("\n")[0];
    expect(pnpm("pnpm@10.20.0+sha512.abc")).toBe("npm install -g pnpm@10.20.0");
    for (const hostile of ["pnpm@1.2.3; id", "pnpm@1.2.3-$(id)", "pnpm@1.2.3\nid", "yarn@4.0.0"]) {
      expect(pnpm(hostile)).toBe("npm install -g pnpm");
    }
    const range = (version: string) =>
      suggest("pnpm", {
        "pnpm-lock.yaml": "",
        "package.json": JSON.stringify({
          devEngines: { packageManager: { name: "pnpm", version } },
        }),
      }).setup.run.split("\n")[0];
    expect(range("^12.26.0")).toBe("npm install -g pnpm@12");
    expect(range("$(id)")).toBe("npm install -g pnpm");
  });

  it("copies the packages a pnpm lockfile takes from the repository, and names other hosts", () => {
    const { setup, hosts } = suggest("pnpm", {
      "pnpm-lock.yaml": [
        "    resolution: {integrity: sha512-a==, tarball: file:deps/a-1.0.0.tgz}",
        "    resolution: {directory: modules/a, type: directory}",
        "    resolution: {directory: modules/b, type: directory}",
        "    resolution: {directory: ../outside, type: directory}",
        "    resolution: {tarball: https://codeload.example.com/a/b/tar.gz/c}",
        "",
      ].join("\n"),
    });
    expect(setup.copy).toEqual(["pnpm-lock.yaml", "deps/*.tgz", "modules/*/package.json"]);
    expect(hosts).toEqual(["registry.npmjs.org", "codeload.example.com"]);
  });

  it("offers no wildcard from a lockfile, and nothing that would make the allowlist invalid", () => {
    const { hosts, unreachable } = suggest("uv", {
      "uv.lock": [
        "github.com.",
        "*.example.com",
        "10.0.0.5",
        "localhost",
        "a.example.com:8443",
        "x.t3.internal",
      ]
        .map((host) => `source = { git = "https://${host}/a" }\n`)
        .join(""),
    });
    expect(hosts).toEqual([
      "pypi.org",
      "files.pythonhosted.org",
      "releases.astral.sh",
      "github.com",
    ]);
    expect(unreachable).toEqual([
      "*.example.com",
      "10.0.0.5",
      "localhost",
      "a.example.com:8443",
      "x.t3.internal",
    ]);
  });

  it("picks a Python that every locked package has a wheel for", () => {
    const wheel = (name: string, tags: ReadonlyArray<string>) =>
      `[[package]]\nname = "${name}"\nwheels = [\n${tags
        .map((tag) => `    { url = "https://files.pythonhosted.org/${name}-1-${tag}.whl" },\n`)
        .join("")}]\n`;
    const lock = (requires: string) =>
      `requires-python = "${requires}"\n\n${wheel("a", ["cp312-cp312-manylinux_2_17_x86_64", "cp314-cp314-manylinux_2_17_x86_64"])}\n${wheel("b", ["cp39-abi3-manylinux_2_17_x86_64"])}`;
    for (const [requires, python] of [
      [">=3.11", "3.14"],
      [">=3.11,<3.14", "3.13"],
      ["==3.12.*", "3.12"],
    ] as const) {
      expect(suggest("uv", { "uv.lock": lock(requires) }).setup.run).toContain(
        `uv python install ${python}\n`,
      );
    }
    // Without a wheel for the pinned Python, uv compiles.
    const pinned = suggest("uv", { "uv.lock": lock(">=3.11"), ".python-version": "3.15\n" });
    expect(pinned.setup.run).toMatch(/build-essential\nuv sync/u);
    expect(pinned.hosts).toContain("apt.test");
  });

  it("adds a setup once, and allows only the hosts that are blocked", () => {
    const base = { copy: ["a"], run: "one" };
    const added = { copy: ["a", "b"], run: "two\nthree" };
    const both = { copy: ["a", "b"], run: "one\n\ntwo\nthree" };
    expect(addVmSetup(base, added)).toEqual(both);
    expect(addVmSetup(both, added)).toEqual(both);

    const allowlist = ["*.crates.io", { host: "pypi.org" }];
    const missing = missingVmHosts(allowlist, [
      "index.crates.io",
      "pypi.org",
      "registry.npmjs.org",
      "github.com",
    ]);
    expect(allowVmHosts(allowlist, missing)).toEqual([
      ...allowlist,
      { host: "registry.npmjs.org", registry: "npm" },
      "github.com",
    ]);
  });
});
