import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);
import { manualServerUpdateCommand, resolveVersionMismatch } from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same T3 Code version.";

describe("versionSkew", () => {
  it("builds the update command from checked fields only", () => {
    const version = "0.0.45-f10.901";
    const launcher = (baseDir: string) =>
      ({ kind: "t3-launcher", launcher: "/repo/planted", baseDir }) as const;
    expect(manualServerUpdateCommand(version, launcher("/data/maria's home"))).toBe(
      `f10 update --base-dir '/data/maria'\\''s home' ${version}`,
    );
    const installer = `curl -fsSL https://dl.f10code.app/install.sh | T3CODE_VERSION=${version} sh`;
    expect(manualServerUpdateCommand(version, launcher("/x\nid"))).toBe(installer);
    expect(manualServerUpdateCommand(version, launcher("--help"))).toBe(installer);
    // Harmless in bash; fish would run it.
    expect(manualServerUpdateCommand(version, launcher("/x\\'; id; #"))).toBe(installer);
    expect(manualServerUpdateCommand(version, { kind: "npm-global", prefix: "/repo" })).toBe(
      installer,
    );
    // The installer would put a second server beside the package's.
    expect(manualServerUpdateCommand(version, { kind: "deb" })).toMatch(/^sudo apt update && /);
    expect(manualServerUpdateCommand("1; id", launcher("/home/u/.f10"))).toBe(
      "curl -fsSL https://dl.f10code.app/install.sh | sh",
    );
  });
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it.each([
    ["0.0.34-nightly.20260823.1124", "0.0.34-nightly.20260824.1125"],
    ["0.0.34-f10.901", "0.0.34-f10.902"],
  ])(
    "warns when server %s is behind a client %s on the same release",
    (serverVersion, clientVersion) => {
      branding.APP_VERSION = clientVersion;

      expect(resolveVersionMismatch(serverVersion)).toEqual({
        clientVersion,
        serverVersion,
        hint: MISMATCH_HINT,
      });
    },
  );
});
