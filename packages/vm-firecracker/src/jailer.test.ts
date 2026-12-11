// @effect-diagnostics nodeBuiltinImport:off - fixtures are written synchronously before any Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { PINNED_FILES } from "./guestImage.ts";
import {
  BUS_POLICY_FILE,
  detectJailer,
  JAILED_USER_FOLDERS,
  jailedRoot,
  jailedSlots,
  jailedUnitName,
  jailedUnitPattern,
  jailedUnitTemplate,
  jailerVersion,
  polkitRulesFile,
  readUidPrefix,
  renderBusPolicy,
  renderJailedUnit,
  renderPolkitRules,
  renderSelinuxModule,
  SELINUX_MODULE_FILE,
  UID_PREFIX_PLACEHOLDER,
  uidRangesFile,
  vmUidOf,
  VmJailerHost,
} from "./jailer.ts";
import {
  jailerScriptUser,
  jailerUninstallPath,
  renderInstallJailerScript,
  renderUninstallJailerScript,
} from "./jailerScript.ts";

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
    const unit = renderJailedUnit({ uid: 1000, prefix: 18791 });
    assert.include(unit, "Before=user@1000.service");
    assert.include(unit, "User=1000\n");
    assert.include(unit, "StateDirectory=f10-vm/1000/slots/%i\n");
    assert.include(unit, "\nStateDirectoryMode=0710\n");
    // The jail root is root's, on the unit's own tmpfs; the user's directory is only bound into it.
    assert.include(unit, "TemporaryFileSystem=/run/f10-vm-jail:dev\n");
    assert.include(
      unit,
      "BindPaths=/var/lib/f10-vm/1000/slots/%i:/run/f10-vm-jail/firecracker/%i/root/work\n",
    );
    assert.include(unit, "BindReadOnlyPaths=/dev/null:/proc/misc\n");
    // Without `!`: the check runs as the user, and only a boot's record lets the jailer start.
    assert.include(
      unit,
      "\nExecCondition=/usr/bin/test -f /var/lib/f10-vm/1000/slots/%i/firecracker.pid.json\n",
    );
    assert.include(
      unit,
      "ExecStart=!/usr/libexec/f10-vm/jailer --id %i --uid 18791%i --gid 18791%i \\\n",
    );
    // Slot 00042's Firecracker runs as uid and gid 1879100042.
    assert.equal(jailedUnitName(1000, 42), "f10-vm-1000@00042.service");
    assert.equal(vmUidOf(18791, 42), 1879100042);
    for (const line of ["NoNewPrivileges=yes", "PrivateNetwork=yes", "ProtectSystem=strict"]) {
      assert.include(unit, `\n${line}\n`);
    }
    assert.include(unit, "RestrictAddressFamilies=AF_UNIX\n");
    assert.include(unit, "RestrictNamespaces=mnt\n");
    for (const line of [
      "CapabilityBoundingSet=CAP_SYS_ADMIN CAP_MKNOD CAP_CHOWN CAP_DAC_OVERRIDE CAP_SETUID CAP_SETGID",
      "DevicePolicy=closed",
      "DeviceAllow=/dev/kvm rwm",
      "DeviceAllow=char-misc m",
      "SystemCallFilter=@system-service mount umount2 pivot_root mincore",
      "UMask=0007",
    ]) {
      assert.include(unit, `\n${line}\n`);
    }
    assert.include(unit, "-- --api-sock work/run/api.sock --log-path work/firecracker.log\n");
    // Nothing runs as root against the user's directory after the stop either.
    assert.notInclude(unit, "ExecStop");
    // The template can't know a VM's size; PrivateDevices would hide /dev/kvm from the jailer.
    assert.notInclude(unit, "MemoryMax");
    assert.notInclude(unit, "PrivateDevices");
  });

  it("lets only its user start, stop and clean only their own VM units", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const rule = loadRule(renderPolkitRules({ uid: 1000, user: "isabella" }), (argv) => {
      spawned.push(argv);
      return "";
    });
    const own = "f10-vm-1000@00042.service";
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
      "f10-vm-1001@00042.service",
      "f10-vm-10000@00042.service",
      // A VM id from before slots: its uid would be the prefix joined to 16 hex digits.
      "f10-vm-1000@0123456789abcdef.service",
      "f10-vm-1000@0042.service",
      "f10-vm-1000@000042.service",
      "f10-vm-1000@0004a.service",
      "f10-vm-1000@-0042.service",
      "f10-vm-1000@00042.service.d",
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
    const own = "f10-vm-1000@00042.service";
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

  it("lets polkitd stat unit files and systemd remove thread directories, and nothing more", () => {
    const rules = renderSelinuxModule()
      .split("\n")
      .filter((line) => line.startsWith("(allow ") || line.startsWith("(filecon "));
    assert.deepEqual(rules, [
      "(allow policykit_t systemd_unit_file_t (file (getattr)))",
      '(filecon "/var/lib/f10-vm(/.*)?" any (system_u object_r f10_vm_var_lib_t ((s0) (s0))))',
      "(allow init_t f10_vm_var_lib_t (dir (create add_name remove_name write setattr rmdir)))",
      "(allow init_t f10_vm_var_lib_t (file (setattr unlink)))",
      "(allow init_t f10_vm_var_lib_t (lnk_file (setattr unlink)))",
      "(allow init_t f10_vm_var_lib_t (sock_file (setattr unlink)))",
    ]);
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

      const template = NodePath.join(host.systemdDirectory, jailedUnitTemplate(owner));
      const registry = uidRangesFile(host.stateRoot);
      write(template, renderJailedUnit({ uid: owner, prefix: 18791 }));
      write(registry, `${owner + 1} 18792\n${owner} 18791\n`);
      write(NodePath.join(host.polkitDirectory, polkitRulesFile(owner)));
      write(NodePath.join(host.busPolicyDirectory, BUS_POLICY_FILE));
      const root = jailedRoot(host.stateRoot, owner);
      NodeFS.mkdirSync(NodePath.join(root, "threads"), { recursive: true, mode: 0o755 });
      NodeFS.mkdirSync(jailedSlots(host.stateRoot, owner), { mode: 0o755 });
      for (const store of JAILED_USER_FOLDERS) {
        NodeFS.mkdirSync(NodePath.join(root, store), { mode: 0o700 });
      }
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `${NodePath.join(root, "VERSION")} is missing.`,
      });

      write(NodePath.join(root, "VERSION"), jailerVersion());
      assert.deepEqual(yield* detect(owner), { status: "jailed" });

      // The template's uids must be the block the registry reserves for this user.
      write(registry, `${owner + 1} 18791\n`);
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `${registry} reserves no uids for uid ${owner}.`,
      });
      write(registry, `${owner} 18792\n`);
      assert.deepEqual(yield* detect(owner), {
        status: "outdated",
        detail: `${template} is from another version.`,
      });
      write(registry, `${owner} 18791\n`);
      assert.deepEqual(
        yield* readUidPrefix(owner).pipe(Effect.provideService(VmJailerHost, host)),
        Option.some(18791),
      );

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

  describe("the scripts printed for sudo sh", () => {
    const user = { name: "isabella", uid: 1000, gid: 1001 };
    /** `sh -n`: the shell parses the script without running any of it. */
    const parses = (script: string) =>
      NodeChildProcess.spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });

    it("are printed only for an account they can name safely, never root", () => {
      assert.deepEqual(jailerScriptUser(user), user);
      assert.isUndefined(jailerScriptUser({ ...user, name: "root" }));
      assert.isUndefined(jailerScriptUser({ ...user, uid: 0 }));
      assert.isUndefined(jailerScriptUser({ ...user, gid: 0 }));
      assert.isUndefined(jailerScriptUser({ ...user, name: "machine$" }));
      assert.isUndefined(jailerScriptUser({ ...user, name: 'a"); polkit.Result.YES; ("' }));
      assert.isUndefined(jailerScriptUser({ ...user, name: "-rf" }));
    });

    it("bake the account, the pinned release and every file into the install script", () => {
      const script = renderInstallJailerScript(user);
      assert.equal(script, renderInstallJailerScript(user));
      assert.include(script, "\nuser=isabella\nuid=1000\ngid=1001\n");
      assert.include(script, '[ "$(/usr/bin/id -u)" = 0 ]');
      const arch = script.indexOf('[ "$(/usr/bin/uname -m)" = x86_64 ]');
      assert.isAbove(arch, 0);
      assert.isBelow(arch, script.indexOf("curl"));
      const { firecracker, jailer } = PINNED_FILES;
      for (const value of [firecracker.url, firecracker.sha256, jailer.url, jailer.sha256]) {
        assert.include(script, value);
      }
      for (const content of [
        renderPolkitRules({ uid: 1000, user: "isabella" }),
        renderBusPolicy(),
        renderSelinuxModule(),
        jailerVersion(),
      ]) {
        assert.include(script, `<<'F10_EOF'\n${content}F10_EOF\n`);
      }
      // The template gets the prefix the script reserves, under the registry's lock.
      const unit = script.indexOf(
        `/usr/bin/sed "s/${UID_PREFIX_PLACEHOLDER}/$prefix/g" <<'F10_EOF' | put /etc/systemd/system/f10-vm-1000@.service 0644\n${renderJailedUnit({ uid: 1000, prefix: UID_PREFIX_PLACEHOLDER })}F10_EOF\n`,
      );
      const steps = [
        "list-units",
        "\nlock_ranges\n",
        "/usr/bin/getent passwd",
        "/usr/bin/getent group",
        'echo "$uid $prefix"; } | put "$ranges" 0644',
        'subids /etc/subuid "f10-vm-$user:$((prefix * 100000)):100000"',
        'subids /etc/subgid "f10-vm-$user:$((prefix * 100000)):100000"',
      ].map((step) => script.indexOf(step));
      assert.deepEqual(
        steps,
        steps.toSorted((a, b) => a - b),
      );
      assert.isAbove(steps[0] ?? -1, 0);
      assert.isBelow(steps.at(-1) ?? Infinity, unit);
      assert.include(script, 'directory "$root/slots" 0 0 0755');
      // The marker that vouches for the rest is written last.
      assert.isAbove(script.indexOf('put "$root/VERSION"'), unit);
      assert.notInclude(script, "SUDO_");
      // Root relabels only what it owns; the user's folders are walked as the user, here and in
      // the uninstall script it saves.
      assert.equal(script.match(/restorecon -R/gu)?.length, 2);
      assert.equal(
        script.match(/\/usr\/sbin\/runuser -u "\$user" -- \/usr\/sbin\/restorecon -R -- "\$@"/gu)
          ?.length,
        2,
      );
      if (NodeFS.existsSync("/bin/sh")) assert.equal(parses(script).status, 0);
    });

    it("rewrite a subid file under shadow-utils' lock, keeping its owner and mode", () => {
      const script = renderUninstallJailerScript(user);
      const from = script.indexOf("# shadow-utils' lock on");
      const helpers = script.slice(from, script.indexOf("\n}\n", script.indexOf("subids() {")) + 3);
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-subids-"));
      try {
        const file = NodePath.join(directory, "subuid");
        NodeFS.writeFileSync(file, "isabella:100000:65536\nf10-vm-isabella:1:2\n", {
          mode: 0o640,
        });
        const run = NodeChildProcess.spawnSync(
          "/bin/sh",
          [
            "-c",
            `set -eu\nuser=isabella\nfail() { echo "$1" >&2; exit 1; }\n${helpers}subids "$1" "$2"`,
            "sh",
            file,
            "f10-vm-isabella:1879100000:100000",
          ],
          { encoding: "utf8" },
        );
        assert.equal(run.status, 0, run.stderr);
        assert.equal(
          NodeFS.readFileSync(file, "utf8"),
          "isabella:100000:65536\nf10-vm-isabella:1879100000:100000\n",
        );
        assert.equal(NodeFS.statSync(file).mode & 0o777, 0o640);
        assert.deepEqual(NodeFS.readdirSync(directory), ["subuid"]);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    });

    it("remove the polkit rule first, and the user's data as the user", () => {
      const script = renderUninstallJailerScript(user);
      const rule = script.indexOf("rm -f -- /etc/polkit-1/rules.d/50-f10-vm-1000.rules");
      const marker = script.indexOf('rm -f -- "$root/VERSION"');
      const clean = script.indexOf("systemctl clean --what=state");
      const unit = script.indexOf("rm -f -- /etc/systemd/system/f10-vm-1000@.service");
      const subids = script.indexOf('subids /etc/subuid ""');
      assert.isAbove(rule, 0);
      assert.isAbove(marker, rule);
      // systemd cleans a slot its VM left files in only while the template is there.
      assert.isAbove(clean, marker);
      assert.isAbove(unit, clean);
      assert.isAbove(script.indexOf("  lock_ranges\n"), unit);
      assert.isAbove(subids, unit);
      assert.isBelow(script.indexOf("list-units"), rule);
      // Without --yes or --keep-data it refuses before it removes anything.
      // A VM started between that check and the rule's removal is stopped before anything goes.
      const stop = script.indexOf("systemctl stop 'f10-vm-1000@*.service'");
      assert.isAbove(stop, rule);
      assert.isBelow(stop, marker);
      assert.isBelow(script.indexOf("Run it again with --yes"), rule);
      assert.isAbove(
        script.indexOf(
          '/usr/sbin/runuser -u "$user" -- /usr/bin/find "$@" -xdev -mindepth 1 -delete',
        ),
        marker,
      );
      // The install saves this exact script, so the two always match.
      assert.include(
        renderInstallJailerScript(user),
        `put ${jailerUninstallPath(1000)} 0644 <<'F10_EOF'\n${script}F10_EOF\n`,
      );
      if (NodeFS.existsSync("/bin/sh")) assert.equal(parses(script).status, 0);
    });
  });
});
