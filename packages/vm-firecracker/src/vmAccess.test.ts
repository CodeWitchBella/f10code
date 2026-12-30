// oxlint-disable effecttsgo/node-builtin-import -- gating checks the host's setfacl, and the broker's fixture is read, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { HostCommand } from "./hostCommand.ts";
import { RUN_SOCKETS, vmFilesIn } from "./FirecrackerVmRuntime.ts";
import {
  brokerVmAccess,
  grantSpec,
  makeVmAccess,
  restrictRunSpec,
  revokeSpec,
  type VmFiles,
} from "./vmAccess.ts";
import { makeVmBroker } from "./vmBroker.ts";
import { fakeBroker } from "./vmBroker.testkit.ts";

// The grants run in the user manager.
const hasAclTools = [
  "/usr/bin/setfacl",
  "/usr/bin/getfacl",
  `${HostProcess.Environment.defaultValue().XDG_RUNTIME_DIR}/systemd/private`,
].every((tool) => NodeFS.existsSync(tool));

const slot = "/home/user/.f10/vm/slots/00042";
const files: VmFiles = {
  directory: slot,
  hibernation: `${slot}/hibernation`,
  readWrite: [`${slot}/data.ext4`, `${slot}/serial.log`, `${slot}/hibernation/memory`],
  run: `${slot}/run`,
};
const ids = { owner: 1000, vmUid: 1879100042 };
const runDefaults = [
  "default:user::rwx",
  "default:user:1000:rwx",
  "default:user:1879100042:rwx",
  "default:group::---",
  "default:mask::rwx",
  "default:other::---",
];
const spec = (acls: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
  acls.map(([file, entries]) => `# file: ${file}\n${entries.join("\n")}\n\n`).join("");

describe("vmAccess", () => {
  it("grants the VM's uid its directory, its existing files and binding in run/", () => {
    const existing = [`${slot}/data.ext4`, `${slot}/serial.log`, `${slot}/run`];
    assert.equal(
      grantSpec(files, existing, ids),
      spec([
        [slot, ["user::rwx", "user:1879100042:--x", "group::---", "mask::--x", "other::---"]],
        [
          `${slot}/data.ext4`,
          ["user::rw-", "user:1879100042:rw-", "group::---", "mask::rw-", "other::---"],
        ],
        [
          `${slot}/serial.log`,
          ["user::rw-", "user:1879100042:rw-", "group::---", "mask::rw-", "other::---"],
        ],
        [
          `${slot}/run`,
          [
            "user::rwx",
            "user:1879100042:rwx",
            "group::---",
            "mask::rwx",
            "other::---",
            ...runDefaults,
          ],
        ],
      ]),
    );
    // A snapshot's files, once the guest runs: run/ keeps its restriction.
    const snapshot = grantSpec(
      files,
      [`${slot}/hibernation`, `${slot}/hibernation/memory`, `${slot}/run`],
      ids,
      "keep",
    );
    assert.include(snapshot, `# file: ${slot}/hibernation\nuser::rwx\nuser:1879100042:--x\n`);
    assert.include(
      snapshot,
      `# file: ${slot}/hibernation/memory\nuser::rw-\nuser:1879100042:rw-\n`,
    );
    assert.notInclude(snapshot, `# file: ${slot}/run\n`);
  });

  it("leaves the VM's uid no way to add or swap a socket once both are bound", () => {
    assert.equal(
      restrictRunSpec(`${slot}/run`, ids),
      spec([
        [
          `${slot}/run`,
          [
            "user::rwx",
            "user:1879100042:r-x",
            "group::---",
            "mask::r-x",
            "other::---",
            ...runDefaults,
          ],
        ],
      ]),
    );
  });

  it("revokes every entry, run/'s default ACL too, and keeps the group out of the slot", () => {
    assert.equal(
      revokeSpec(files, [`${slot}/hibernation`, `${slot}/run`, `${slot}/data.ext4`]),
      spec([
        [slot, ["user::rwx", "group::---", "other::---", "mask::---"]],
        [`${slot}/hibernation`, ["user::rwx", "group::---", "other::---"]],
        [`${slot}/run`, ["user::rwx", "group::---", "other::---"]],
        [`${slot}/data.ext4`, ["user::rw-", "group::---", "other::---"]],
      ]),
    );
  });

  // The broker sets these ACLs for a sandboxed server (nix/f10-vm-launch/src/slot_acl.rs).
  it("grants what the host VM broker grants", () => {
    const golden: {
      readonly runSockets: ReadonlyArray<string>;
      readonly cases: ReadonlyArray<{
        readonly op: "grantVm" | "grantSnapshot" | "restrictRun";
        readonly writableSetup?: boolean;
        readonly directory: string;
        readonly owner: number;
        readonly vmUid: number;
        readonly existing: ReadonlyArray<string>;
        readonly spec: string;
      }>;
    } = JSON.parse(
      NodeFS.readFileSync(
        new URL("../../../nix/f10-vm-launch/src/slot-acl-golden.json", import.meta.url),
        "utf8",
      ),
    );
    // restrictRun's sockets: the broker checks the same two.
    assert.deepStrictEqual(golden.runSockets, [RUN_SOCKETS.api, RUN_SOCKETS.vsock]);
    assert.isNotEmpty(golden.cases);
    for (const {
      op,
      writableSetup,
      directory,
      owner,
      vmUid,
      existing,
      spec: expected,
    } of golden.cases) {
      const own = vmFilesIn(directory);
      // A setup build's output follows the VM's own files, as the runtime appends it.
      const slotFiles = writableSetup
        ? { ...own, readWrite: [...own.readWrite, `${directory}/setup.img`] }
        : own;
      const present = existing.map((name) => `${directory}/${name}`);
      const vm = { owner, vmUid };
      assert.equal(
        op === "restrictRun"
          ? restrictRunSpec(slotFiles.run, vm)
          : grantSpec(slotFiles, present, vm, op === "grantVm" ? "grant" : "keep"),
        expected,
      );
    }
  });

  it("quotes a path as getfacl does", () => {
    const quoted = revokeSpec({ ...files, directory: "/tmp/a b\\c\nd", readWrite: [] }, []);
    assert.isTrue(quoted.startsWith("# file: /tmp/a\\040b\\134c\\012d\n"));
  });

  it.live.runIf(hasAclTools)("applies each step with the host's setfacl", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-access-" });
      const real: VmFiles = {
        directory,
        hibernation: path.join(directory, "hibernation"),
        readWrite: [path.join(directory, "data.ext4"), path.join(directory, "serial.log")],
        run: path.join(directory, "run"),
      };
      yield* fs.makeDirectory(real.run);
      yield* fs.writeFileString(path.join(directory, "data.ext4"), "");
      const acl = (file: string) => spawner.string(ChildProcess.make("getfacl", ["-cpn", file]));
      const access = yield* makeVmAccess("/usr/bin/setfacl");
      const vm = { owner: process.getuid?.() ?? 1000, vmUid: 1879100042 };

      yield* access.grantVm(real, vm);
      assert.include(yield* acl(path.join(directory, "data.ext4")), "user:1879100042:rw-");
      assert.include(yield* acl(real.run), "default:user:1879100042:rwx");
      // Nothing bound there: the VM's uid keeps run/ until its sockets are checked.
      const refused = yield* Effect.flip(access.restrictRun(real.run, ["api.sock"], vm));
      assert.equal(refused.socket, path.join(real.run, "api.sock"));
      assert.include(yield* acl(real.run), "user:1879100042:rwx");

      // Two real sockets, ours: the VM's only if its uid is the one that bound them.
      const names = ["api.sock", "v.sock"];
      for (const name of names) {
        yield* Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const server = NodeNet.createServer();
            server.listen(path.join(real.run, name), () => resume(Effect.succeed(server)));
          }),
          (server) => Effect.sync(() => server.close()),
        );
      }
      const foreign = yield* Effect.flip(access.restrictRun(real.run, names, vm));
      assert.equal(foreign.socket, path.join(real.run, "api.sock"));
      yield* access.restrictRun(real.run, names, { ...vm, vmUid: vm.owner });
      assert.include(yield* acl(real.run), `\nuser:${vm.owner}:r-x\n`);

      yield* access.revokeVm(real);
      for (const file of [directory, real.run, path.join(directory, "data.ext4")]) {
        assert.notInclude(yield* acl(file), "1879100042");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("vmAccess, whatever the host's tools do", () => {
  const vm = { owner: process.getuid?.() ?? 1000, vmUid: 1879100042 };
  const slotWith = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slot-" });
    const own = vmFilesIn(path.join(base, "slot"));
    yield* fs.makeDirectory(own.run, { recursive: true });
    return { fs, path, own, outside: path.join(base, "outside") };
  });

  it.live("closes run/ before it looks at the sockets there", () =>
    Effect.gen(function* () {
      const { path, own } = yield* slotWith;
      yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer();
          server.listen(path.join(own.run, "api.sock"), () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      const ran: Array<string> = [];
      const access = yield* makeVmAccess("/nonexistent/setfacl").pipe(
        Effect.provideService(HostCommand, {
          run: (commands) => {
            ran.push(...commands.map(([program = ""]) => program));
            return Effect.succeed({ type: "exited", code: 0, stdout: `c1f8 ${vm.vmUid}\n` });
          },
        }),
      );
      yield* access.restrictRun(own.run, ["api.sock"], vm);
      assert.deepEqual(ran, ["/usr/bin/setfacl", "/usr/bin/stat"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Ubuntu 26.04's setfacl follows links, `-P` or not.
  it.live("grants nothing in a slot with a link", () =>
    Effect.gen(function* () {
      const disk = (own: VmFiles) => own.readWrite[0]!;
      for (const place of ["link", "hard link", "linked folder", "linked slot"] as const) {
        const { fs, own, outside } = yield* slotWith;
        yield* fs.makeDirectory(outside);
        yield* fs.writeFileString(`${outside}/secret`, "");
        if (place === "link") yield* fs.symlink(`${outside}/secret`, disk(own));
        if (place === "hard link") yield* fs.link(`${outside}/secret`, disk(own));
        if (place === "linked folder") yield* fs.symlink(outside, own.hibernation);
        if (place === "linked slot") {
          yield* fs.remove(own.directory, { recursive: true });
          yield* fs.symlink(outside, own.directory);
        }
        const access = yield* makeVmAccess("/nonexistent/setfacl").pipe(
          Effect.provideService(HostCommand, { run: () => Effect.die("granted") }),
        );
        for (const grant of [access.grantVm, access.grantSnapshot]) {
          const refused = yield* Effect.flip(grant(own, vm));
          assert.include(refused.message, "is a link, or not the server's user's own", place);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("vmAccess through the host VM broker", () => {
  it.live("asks the broker to grant and restrict a slot it names by unit and number", () =>
    Effect.gen(function* () {
      const broker = yield* fakeBroker((request, { send }) =>
        request.op === "restrictRun"
          ? send({
              type: "error",
              code: 66,
              message: "run/v.sock is not a socket the VM's own uid bound",
            })
          : send({ type: "done" }),
      );
      const vm = { unit: "f10-vm-0123456789abcdef.service", slot: 42, files: vmFilesIn(slot) };
      const local = yield* makeVmAccess("/nonexistent/setfacl");
      const access = brokerVmAccess(makeVmBroker(Result.succeed(broker.socket)), local, vm);

      yield* access.grantVm(vmFilesIn(slot), ids);
      yield* access.grantSnapshot(vmFilesIn(slot), ids);
      const restricted = yield* Effect.flip(
        access.restrictRun(`${slot}/run`, [RUN_SOCKETS.api, RUN_SOCKETS.vsock], ids),
      );
      assert.equal(restricted.step, "restrict-run");
      assert.include(restricted.message, "run/v.sock is not a socket the VM's own uid bound");
      // A setup build's output too, which the broker grants when asked; nothing else.
      const own = vmFilesIn(slot);
      yield* access.grantVm({ ...own, readWrite: [...own.readWrite, `${slot}/setup.img`] }, ids);
      const extra = yield* Effect.flip(
        access.grantVm({ ...own, readWrite: [...own.readWrite, `${slot}/layer.sqfs`] }, ids),
      );
      assert.equal(extra.step, "grant");
      assert.include(extra.message, "host VM broker");

      assert.deepStrictEqual(
        broker.requests.map(({ protocol: _, ...request }) => request),
        [
          { op: "grantVm", writableSetup: false, unit: vm.unit, slot: 42 },
          { op: "grantSnapshot", writableSetup: false, unit: vm.unit, slot: 42 },
          { op: "restrictRun", unit: vm.unit, slot: 42 },
          { op: "grantVm", writableSetup: true, unit: vm.unit, slot: 42 },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
