// @effect-diagnostics nodeBuiltinImport:off - the scripts are parsed by /bin/sh synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  APT_ARCHIVE_KEY,
  APT_KEYRING_PATH,
  APT_SOURCE_PATH,
  dearmoredBase64,
  renderAptSource,
  renderInstallLauncherScript,
  renderUninstallLauncherScript,
} from "./launcherScript.ts";

/** `sh -n`: the shell parses the script without running any of it. */
const parses = (script: string) =>
  NodeChildProcess.spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" }).status === 0;

const COMMITTED_KEY = NodePath.join(
  import.meta.dirname,
  "../../../packaging/apt/f10code-archive-keyring.asc",
);

describe("the launcher setup printed for sudo sh", () => {
  it("adds the repository on the server's track before installing the package from it", () => {
    const script = renderInstallLauncherScript("nightly");
    const update = script.indexOf("apt-get update");
    assert.isAbove(update, script.indexOf(`put ${APT_KEYRING_PATH}`));
    assert.isAbove(update, script.indexOf(`put ${APT_SOURCE_PATH}`));
    assert.isAbove(
      script.indexOf("apt-get install -y -o Dpkg::Options::=--force-confnew f10code-vm-launcher"),
      update,
    );
    assert.include(script, `<<'F10_EOF'\n${renderAptSource("nightly")}F10_EOF\n`);
    assert.include(renderAptSource("stable"), "Suites: stable\n");
    // Without the key, it refuses before it writes anything.
    if (APT_ARCHIVE_KEY === undefined) {
      assert.isBelow(script.indexOf("has no signing key yet"), script.indexOf("mktemp"));
    }
    assert.include(renderUninstallLauncherScript(), "apt-get purge -y f10code-vm-launcher\n");
    if (NodeFS.existsSync("/bin/sh")) {
      assert.isTrue(parses(script));
      assert.isTrue(parses(renderUninstallLauncherScript()));
    }
  });

  it("carries the committed signing key, as the keyring apt reads", () => {
    const committed = NodeFS.existsSync(COMMITTED_KEY)
      ? NodeFS.readFileSync(COMMITTED_KEY, "utf8")
      : "";
    assert.equal(
      APT_ARCHIVE_KEY,
      committed.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----") ? committed : undefined,
    );
    const armored =
      "-----BEGIN PGP PUBLIC KEY BLOCK-----\nComment: test\n\nAAEC\nAwQ=\n=abcd\n-----END PGP PUBLIC KEY BLOCK-----\n";
    assert.equal(dearmoredBase64(armored), "AAEC\nAwQ=");
  });
});
