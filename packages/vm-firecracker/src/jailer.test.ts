// @effect-diagnostics nodeBuiltinImport:off - fixtures are written synchronously before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  BUS_POLICY_FILE,
  detectJailer,
  JAILED_STORES,
  jailedRoot,
  jailedUnitPattern,
  jailedUnitTemplate,
  jailerVersion,
  polkitRulesFile,
  renderBusPolicy,
  renderJailedUnit,
  renderPolkitRules,
  renderSelinuxModule,
  SELINUX_MODULE_FILE,
  VmJailerHost,
} from "./jailer.ts";

type Rule = (
  action: { readonly id: string; readonly lookup: (key: string) => string | undefined },
  subject: { readonly user: string },
) => string;

/**
 * Runs the rendered rules file as polkit would, and returns its rule. `spawn` throws on a
 * helper's failure, as polkit's does.
 */
const loadRule = (source: string, spawn: (argv: ReadonlyArray<string>) => string): Rule => {
  let rule: Rule | undefined;
  const polkit = {
    Result: { YES: "yes", NOT_HANDLED: "not-handled" },
    addRule: (added: Rule) => {
      rule = added;
    },
    spawn,
  };
  new Function("polkit", source)(polkit);
  if (rule === undefined) throw new Error("The rules file added no rule.");
  return rule;
};

const ask = (rule: Rule, user: string, unit: string | undefined, verb: string) =>
  rule(
    {
      id: "org.freedesktop.systemd1.manage-units",
      lookup: (key) => (key === "unit" ? unit : key === "verb" ? verb : undefined),
    },
    { user },
  );

describe("jailer setup", () => {
  it("renders the template unit for one user", () => {
    const unit = renderJailedUnit({ uid: 1000, gid: 1001 });
    assert.include(unit, "Before=user@1000.service");
    assert.include(unit, "User=1000\n");
    assert.include(unit, "StateDirectory=f10-vm/1000/threads/%i\n");
    // The jail root is root's, on the unit's own tmpfs; the user's directory is only bound into it.
    assert.include(unit, "TemporaryFileSystem=/run/f10-vm-jail:dev\n");
    assert.include(
      unit,
      "BindPaths=/var/lib/f10-vm/1000/threads/%i:/run/f10-vm-jail/firecracker/%i/root/work\n",
    );
    assert.include(unit, "BindReadOnlyPaths=/dev/null:/proc/misc\n");
    assert.include(
      unit,
      "ExecStart=+/usr/libexec/f10-vm/jailer --id %i --uid 1000 --gid 1001 \\\n",
    );
    assert.include(unit, "-- --api-sock work/run/api.sock --log-path work/firecracker.log\n");
    // Nothing runs as root against the user's directory after the stop either.
    assert.notInclude(unit, "ExecStop");
    // The template can't know a VM's size, and must never hand the user a device policy to break.
    assert.notInclude(unit, "MemoryMax");
    assert.notInclude(unit, "PrivateDevices");
  });

  it("lets only its user start, stop and clean only their own VM units", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const rule = loadRule(renderPolkitRules({ uid: 1000, user: "isabella" }), (argv) => {
      spawned.push(argv);
      return "";
    });
    const own = "f10-vm-1000@0123456789abcdef.service";
    for (const verb of ["start", "stop", "clean", "reset-failed"]) {
      assert.equal(ask(rule, "isabella", own, verb), "yes");
    }
    assert.deepEqual(spawned[0], [
      "/usr/bin/test",
      "-f",
      "/etc/systemd/system/f10-vm-1000@.service",
    ]);
    for (const verb of ["kill", "set-property", "restart", "reload", "enable"]) {
      assert.equal(ask(rule, "isabella", own, verb), "not-handled");
    }
    for (const unit of [
      "f10-vm-1001@0123456789abcdef.service",
      "f10-vm-10000@0123456789abcdef.service",
      "f10-vm-1000@0123456789ABCDEF.service",
      "f10-vm-1000@0123456789abcde.service",
      "f10-vm-1000@0123456789abcdef0.service",
      "f10-vm-1000@0123456789abcdef.service.d",
      "f10-vm-1000@.service",
      "f10-vm-0123456789abcdef.service",
      "sshd.service",
      undefined,
    ]) {
      assert.equal(ask(rule, "isabella", unit, "start"), "not-handled", String(unit));
    }
    assert.equal(ask(rule, "mallory", own, "start"), "not-handled");
    assert.equal(
      rule(
        { id: "org.freedesktop.systemd1.manage-unit-files", lookup: () => own },
        {
          user: "isabella",
        },
      ),
      "not-handled",
    );
    assert.isTrue(jailedUnitPattern(1000).test(own));
    assert.isFalse(jailedUnitPattern(100).test(own));
  });

  it("answers nothing once the unit template is gone or can't be checked", () => {
    // systemd asks the same for a transient unit of that name, which would be the user's own.
    const own = "f10-vm-1000@0123456789abcdef.service";
    const source = renderPolkitRules({ uid: 1000, user: "isabella" });
    const missing = loadRule(source, () => {
      throw new Error("Helper exited with non-zero exit status 1");
    });
    const unavailable = loadRule(source, () => {
      throw new Error("Error spawning helper: No such file or directory");
    });
    for (const rule of [missing, unavailable]) {
      for (const verb of ["start", "stop", "clean"]) {
        assert.equal(ask(rule, "isabella", own, verb), "not-handled");
      }
    }
  });

  it("allows CleanUnit on the bus and nothing else", () => {
    const policy = renderBusPolicy();
    assert.equal(policy.match(/<allow /gu)?.length, 1);
    assert.include(policy, 'send_member="CleanUnit"');
    assert.include(policy, 'send_destination="org.freedesktop.systemd1"');
  });

  it("lets polkitd stat unit files under SELinux, and nothing more", () => {
    const rules = renderSelinuxModule()
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith(";"));
    assert.deepEqual(rules, ["(allow policykit_t systemd_unit_file_t (file (getattr)))"]);
  });

  it.effect("tells an installed setup from a missing or outdated one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jailer-detect-" });
      const owner = process.getuid?.() ?? 1000;
      const uid = 4242;
      const host = {
        libexec: NodePath.join(base, "libexec"),
        stateRoot: NodePath.join(base, "var"),
        systemdDirectory: NodePath.join(base, "systemd"),
        polkitDirectory: NodePath.join(base, "polkit"),
        busPolicyDirectory: NodePath.join(base, "dbus"),
        selinuxfs: NodePath.join(base, "selinux"),
        owner,
      };
      // The user's own folders belong to `uid`; a test can only make them as itself.
      const detect = (forUid: number) =>
        detectJailer(forUid).pipe(Effect.provideService(VmJailerHost, host));
      const write = (file: string, content = "", mode = 0o644) => {
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o755 });
        NodeFS.writeFileSync(file, content, { mode });
        NodeFS.chmodSync(file, mode);
      };

      assert.deepEqual(yield* detect(owner), { status: "not-installed" });
      assert.deepEqual(yield* detect(0), { status: "not-installed" });

      write(NodePath.join(host.libexec, "VERSION"), jailerVersion());
      write(NodePath.join(host.libexec, "jailer"), "", 0o755);
      write(NodePath.join(host.libexec, "firecracker"), "", 0o755);
      // Another user's setup isn't this one's.
      assert.deepEqual(yield* detect(owner), { status: "not-installed" });

      write(NodePath.join(host.systemdDirectory, jailedUnitTemplate(owner)));
      write(NodePath.join(host.polkitDirectory, polkitRulesFile(owner)));
      write(NodePath.join(host.busPolicyDirectory, BUS_POLICY_FILE));
      const root = jailedRoot(host.stateRoot, owner);
      NodeFS.mkdirSync(NodePath.join(root, "threads"), { recursive: true, mode: 0o755 });
      for (const store of JAILED_STORES) {
        NodeFS.mkdirSync(NodePath.join(root, store), { mode: 0o700 });
      }
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `${NodePath.join(root, "VERSION")} is missing.`,
      });

      write(NodePath.join(root, "VERSION"), jailerVersion());
      assert.deepEqual(yield* detect(owner), { status: "jailed" });

      // Under SELinux, polkit's template check needs the module.
      write(NodePath.join(host.selinuxfs, "enforce"), "1");
      const selinuxModule = NodePath.join(host.libexec, SELINUX_MODULE_FILE);
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `SELinux is on, and ${selinuxModule} is missing.`,
      });
      write(selinuxModule, renderSelinuxModule());
      assert.deepEqual(yield* detect(owner), { status: "jailed" });

      NodeFS.chmodSync(NodePath.join(host.libexec, "jailer"), 0o777);
      assert.equal((yield* detect(owner)).status, "outdated");
      NodeFS.chmodSync(NodePath.join(host.libexec, "jailer"), 0o755);

      write(NodePath.join(host.libexec, "VERSION"), "firecracker v0.0.1\nformat 1\n");
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `${NodePath.join(host.libexec, "VERSION")} is from another version.`,
      });
      write(NodePath.join(host.libexec, "VERSION"), jailerVersion());

      NodeFS.rmSync(NodePath.join(host.polkitDirectory, polkitRulesFile(owner)));
      assert.equal((yield* detect(owner)).status, "outdated");
      write(NodePath.join(host.polkitDirectory, polkitRulesFile(owner)));

      // The stores must be the user's, and `uid` isn't the test's.
      write(NodePath.join(host.systemdDirectory, jailedUnitTemplate(uid)));
      NodeFS.mkdirSync(NodePath.join(jailedRoot(host.stateRoot, uid), "threads"), {
        recursive: true,
      });
      assert.equal((yield* detect(uid)).status, "outdated");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
