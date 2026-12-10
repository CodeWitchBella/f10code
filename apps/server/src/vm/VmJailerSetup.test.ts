// @effect-diagnostics nodeBuiltinImport:off - fixtures are read synchronously after the setup runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { detectJailer, jailerVersion, VmJailerHost } from "@t3tools/vm-firecracker/jailer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { applyPlan, installPlan, sudoUser } from "./VmJailerSetup.ts";

describe("VmJailerSetup", () => {
  it("takes the user only from what sudo sets, and never root", () => {
    const env = { SUDO_UID: "1000", SUDO_GID: "1000", SUDO_USER: "isabella" };
    assert.deepEqual(sudoUser(env), { uid: 1000, gid: 1000, name: "isabella" });
    assert.isUndefined(sudoUser({}));
    assert.isUndefined(sudoUser({ ...env, SUDO_UID: "0" }));
    assert.isUndefined(sudoUser({ ...env, SUDO_USER: "root" }));
    assert.isUndefined(sudoUser({ ...env, SUDO_UID: "1000 " }));
    assert.isUndefined(sudoUser({ ...env, SUDO_USER: 'a"); polkit.Result.YES; ("' }));
  });

  it.effect("writes a setup the server then finds installed, and rewrites it on a rerun", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jailer-setup-" });
      const self = process.getuid?.() ?? 1000;
      const host = {
        libexec: NodePath.join(base, "libexec"),
        stateRoot: NodePath.join(base, "var"),
        systemdDirectory: NodePath.join(base, "systemd"),
        polkitDirectory: NodePath.join(base, "polkit"),
        busPolicyDirectory: NodePath.join(base, "dbus"),
        // Root's parts, as the test's own user can make them.
        owner: self,
      };
      for (const directory of [
        host.systemdDirectory,
        host.polkitDirectory,
        host.busPolicyDirectory,
      ]) {
        NodeFS.mkdirSync(directory);
      }
      const binaries = {
        jailer: NodePath.join(base, "jailer"),
        firecracker: NodePath.join(base, "fc"),
      };
      NodeFS.writeFileSync(binaries.jailer, "jailer");
      NodeFS.writeFileSync(binaries.firecracker, "firecracker");
      const user = { uid: self, gid: process.getgid?.() ?? self, name: "isabella" };
      const plan = installPlan(host, user);
      assert.equal(plan.at(-1)?.path, NodePath.join(host.stateRoot, String(self), "VERSION"));

      yield* applyPlan(host, plan, binaries);
      const detect = detectJailer(self).pipe(Effect.provideService(VmJailerHost, host));
      assert.deepEqual(yield* detect, { status: "jailed" });
      assert.equal(
        NodeFS.readFileSync(NodePath.join(host.libexec, "firecracker"), "utf8"),
        "firecracker",
      );
      assert.equal(NodeFS.statSync(NodePath.join(host.libexec, "jailer")).mode & 0o777, 0o755);
      assert.equal(
        NodeFS.statSync(NodePath.join(host.stateRoot, String(self), "images")).mode & 0o777,
        0o700,
      );

      // An older install: the rerun replaces it.
      NodeFS.writeFileSync(NodePath.join(host.libexec, "VERSION"), "firecracker v0\nformat 0\n");
      NodeFS.chmodSync(NodePath.join(host.stateRoot, String(self), "threads"), 0o777);
      assert.equal((yield* detect).status, "outdated");
      yield* applyPlan(host, plan, binaries);
      assert.deepEqual(yield* detect, { status: "jailed" });
      assert.equal(
        NodeFS.readFileSync(NodePath.join(host.libexec, "VERSION"), "utf8"),
        jailerVersion(),
      );

      // A symlink where a folder belongs is refused, never followed.
      const threads = NodePath.join(host.stateRoot, String(self), "threads");
      NodeFS.rmSync(threads, { recursive: true });
      NodeFS.symlinkSync(base, threads);
      const refused = yield* Effect.flip(applyPlan(host, plan, binaries));
      assert.include(refused.message, "is not a directory");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
