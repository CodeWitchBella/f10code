// @effect-diagnostics nodeBuiltinImport:off - fixtures are read synchronously after the setup runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { detectJailer, jailerVersion, VmJailerHost } from "@t3tools/vm-firecracker/jailer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { applyPlan, installPlan, sudoUser, uninstallPlan } from "./VmJailerSetup.ts";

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

  it("removes the polkit rule before the unit, and the user's data as the user", () => {
    const host = {
      libexec: "/usr/libexec/f10-vm",
      stateRoot: "/var/lib/f10-vm",
      systemdDirectory: "/etc/systemd/system",
      polkitDirectory: "/etc/polkit-1/rules.d",
      busPolicyDirectory: "/etc/dbus-1/system.d",
      selinuxfs: "/sys/fs/selinux",
      owner: 0,
    };
    const user = { uid: 1000, gid: 1000, name: "isabella" };
    const root = "/var/lib/f10-vm/1000";
    const all = uninstallPlan(host, user, {
      keepData: false,
      threads: ["a1"],
      shared: false,
      selinuxModule: true,
    });
    assert.deepEqual(all.files, [
      "/etc/polkit-1/rules.d/50-f10-vm-1000.rules",
      "/etc/systemd/system/f10-vm-1000@.service",
      `${root}/VERSION`,
      "/etc/dbus-1/system.d/f10-vm.conf",
    ]);
    const userFolders = [
      `${root}/threads/a1`,
      `${root}/images`,
      `${root}/layers`,
      `${root}/agents`,
      `${root}/claude`,
    ];
    assert.deepEqual(all.userFolders, userFolders);
    // Children before parents, each only once the user emptied it.
    assert.deepEqual(all.emptyFolders, [...userFolders, `${root}/threads`, root]);
    assert.equal(all.rootTree, "/usr/libexec/f10-vm");
    assert.equal(all.selinuxModule, "f10-vm");
    assert.isUndefined(
      uninstallPlan(host, user, {
        keepData: false,
        threads: [],
        shared: false,
        selinuxModule: false,
      }).selinuxModule,
    );

    const kept = uninstallPlan(host, user, {
      keepData: true,
      threads: ["a1"],
      shared: true,
      selinuxModule: true,
    });
    assert.deepEqual(kept.files, all.files.slice(0, 3));
    assert.deepEqual(kept.userFolders, []);
    assert.deepEqual(kept.emptyFolders, []);
    assert.isUndefined(kept.rootTree);
    // Other users' polkit rules still need it.
    assert.isUndefined(kept.selinuxModule);
  });

  it("writes and loads the SELinux module only while SELinux is on, before VERSION", () => {
    const host = {
      libexec: "/usr/libexec/f10-vm",
      stateRoot: "/var/lib/f10-vm",
      systemdDirectory: "/etc/systemd/system",
      polkitDirectory: "/etc/polkit-1/rules.d",
      busPolicyDirectory: "/etc/dbus-1/system.d",
      selinuxfs: "/sys/fs/selinux",
      owner: 0,
    };
    const user = { uid: 1000, gid: 1000, name: "isabella" };
    const module = "/usr/libexec/f10-vm/f10-vm.cil";
    const on = installPlan(host, user, { selinux: true });
    const written = on.findIndex((step) => step.kind === "file" && step.path === module);
    const loaded = on.findIndex((step) => step.kind === "selinux-module");
    assert.isAbove(written, -1);
    assert.equal(loaded, written + 1);
    assert.deepEqual(on[loaded], { kind: "selinux-module", path: module });
    assert.equal(on.at(-1)?.path, "/var/lib/f10-vm/1000/VERSION");
    assert.deepEqual(
      on.filter((_, index) => index !== written && index !== loaded),
      installPlan(host, user, { selinux: false }),
    );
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
        selinuxfs: NodePath.join(base, "selinux"),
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
      const plan = installPlan(host, user, { selinux: false });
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
