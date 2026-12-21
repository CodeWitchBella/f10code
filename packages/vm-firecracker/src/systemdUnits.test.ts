// oxlint-disable effecttsgo/node-builtin-import -- gating checks for the user manager's socket once, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Message, MessageType, Variant } from "@particle/dbus-next";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";

import {
  FLATPAK_VM_DIRECTORY,
  launcherArguments,
  SYSTEM_LAUNCHER,
  VmLauncherHost,
} from "./launcher.ts";
import { brokerInstallCommand, brokerProblem, brokerSocket, makeVmBroker } from "./vmBroker.ts";
import * as VmHost from "./vmHost.ts";
import { VmRuntimeConfig } from "./VmRuntime.ts";
import { makeVmSlots, VmSlotHost } from "./vmSlots.ts";
import { fakeBroker, type FakeBrokerRequest } from "./vmBroker.testkit.ts";
import {
  ISOLATED_UNIT_SANDBOX,
  VM_UNIT_DESCRIPTION,
  VM_UNIT_SANDBOX,
  vmExecStart,
} from "./vmLayout.ts";
import * as SystemdUnits from "./systemdUnits.ts";

const signal = (fields: {
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly body: ReadonlyArray<unknown>;
}) => new Message({ type: MessageType.SIGNAL, ...fields, body: [...fields.body] });

describe("decodeSignal", () => {
  it("reads a service's exit from PropertiesChanged and the job and unit ends from the manager", () => {
    const path = "/org/freedesktop/systemd1/unit/f10_2dvm_2dabc_2eservice";
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path,
          interface: "org.freedesktop.DBus.Properties",
          member: "PropertiesChanged",
          body: [
            "org.freedesktop.systemd1.Service",
            {
              Result: new Variant("s", "signal"),
              ExecMainStatus: new Variant("i", 9),
              MainPID: new Variant("u", 0),
              ExecMainExitTimestamp: new Variant("t", 1_700_000_000_000_000n),
            },
            [],
          ],
        }),
      ),
      {
        _tag: "PropertiesChanged",
        path,
        changes: { mainPid: 0, result: "signal", execMainStatus: 9 },
      },
    );
    assert.strictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1/unit/home_2emount",
          interface: "org.freedesktop.DBus.Properties",
          member: "PropertiesChanged",
          body: ["org.freedesktop.systemd1.Mount", { Result: new Variant("s", "success") }, []],
        }),
      ),
      undefined,
    );
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1",
          interface: "org.freedesktop.systemd1.Manager",
          member: "JobRemoved",
          body: [7, "/org/freedesktop/systemd1/job/7", "f10-vm-abc.service", "done"],
        }),
      ),
      {
        _tag: "JobRemoved",
        job: "/org/freedesktop/systemd1/job/7",
        unit: "f10-vm-abc.service",
        result: "done",
      },
    );
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1",
          interface: "org.freedesktop.systemd1.Manager",
          member: "UnitRemoved",
          body: ["f10-vm-abc.service", path],
        }),
      ),
      { _tag: "UnitRemoved", path },
    );
  });
});

describe("userUnitFromCgroup", () => {
  it.each([
    [
      "a user service",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.service\n",
      "app-t3code.service",
    ],
    [
      "a terminal's scope in a nested slice",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.gnome.Terminal.slice/vte-spawn-1.scope\n",
      "vte-spawn-1.scope",
    ],
    [
      "a delegated subgroup of a service",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.service/payload\n",
      "app-t3code.service",
    ],
    ["an ssh session", "0::/user.slice/user-1000.slice/session-3.scope\n", undefined],
    ["a container", "0::/\n", undefined],
  ])("finds the unit of %s", (_, cgroup, unit) => {
    assert.strictEqual(SystemdUnits.userUnitFromCgroup(cgroup), unit);
  });
});

const runtimeDir = HostProcess.Environment.defaultValue().XDG_RUNTIME_DIR;
const hasUserManager =
  runtimeDir !== undefined && NodeFS.existsSync(`${runtimeDir}/systemd/private`);

const removal = (events: Stream.Stream<SystemdUnits.UnitEvent, SystemdUnits.SystemdConnectError>) =>
  events.pipe(
    Stream.filter((event) => event._tag === "Removed"),
    Stream.runHead,
    Effect.map((event) => (event._tag === "Some" ? event.value.state : undefined)),
  );

describe("the user manager", () => {
  it.live.runIf(hasUserManager)("runs a transient unit to its exit and stops one", () =>
    Effect.gen(function* () {
      const units = yield* SystemdUnits.SystemdUnits;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-systemd-units-" });
      const prefix = `f10-vm-test-${process.pid}`;
      const unit = (name: string, argv: ReadonlyArray<string>) => ({
        execStart: { path: argv[0]!, argv },
        workingDirectory: directory,
        description: "T3 Code systemd unit client test",
      });
      yield* Effect.addFinalizer(() =>
        units.list(`${prefix}-*`).pipe(
          Effect.flatMap((left) =>
            Effect.forEach(left, ({ name }) => units.stop(name, { wait: false })),
          ),
          Effect.ignore,
        ),
      );

      const failing = `${prefix}-exit.service`;
      const failingEvents = yield* units.watch(failing);
      yield* units.startTransient(failing, unit(failing, ["/bin/sh", "-c", "exit 3"]));
      const failed = yield* removal(failingEvents);
      assert.strictEqual(failed?.result, "exit-code");
      assert.strictEqual(failed?.execMainStatus, 3);

      const stopped = `${prefix}-stop.service`;
      // With the contained VM's sandbox, so systemd rejects any property sent with the wrong type.
      yield* units.startTransient(stopped, {
        ...unit(stopped, ["/bin/sleep", "30"]),
        sandbox: {
          ...VM_UNIT_SANDBOX,
          ReadWritePaths: [directory],
          PrivateUsersEx: "self",
          RestrictNamespaces: true,
        },
      });
      const running = yield* units.read(stopped);
      assert.strictEqual(running?.activeState, "active");
      assert.isAbove(running?.mainPid ?? 0, 0);
      assert.deepStrictEqual(yield* units.list(`${prefix}-*`), [
        { name: stopped, activeState: "active" },
      ]);
      yield* units.stop(stopped);
      assert.strictEqual(yield* units.read(stopped), undefined);
      assert.deepStrictEqual(yield* units.list(`${prefix}-*`), []);

      // As at shutdown: a unit ordered before one whose stop is still running would wait for it,
      // here for half a minute, unless its stop ignores the ordering.
      const blocker = `${prefix}-blocker.service`;
      yield* units.startTransient(
        blocker,
        unit(blocker, ["/bin/sh", "-c", 'trap "" TERM; exec sleep 30']),
      );
      const ended = `${prefix}-ended.service`;
      const endedEvents = yield* units.watch(ended);
      yield* units.startTransient(ended, {
        ...unit(ended, ["/bin/sleep", "30"]),
        before: [blocker],
      });
      yield* units.stop(blocker, { wait: false });
      yield* units.stop(ended, { wait: false });
      yield* removal(endedEvents).pipe(Effect.timeout("5 seconds"));
      assert.strictEqual(yield* units.read(ended), undefined);
      yield* units.stop(ended, { wait: false });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SystemdUnits.layer, NodeServices.layer))),
  );
});

const UNIT = "f10-vm-0123456789abcdef.service";
const SLOTS = "/home/ada/.var/app/app.f10code.F10Code/data/f10/vm/slots";
const SLOT_DIRECTORY = `${SLOTS}/00007`;
const BINARIES = "/app/libexec/f10-vm";
const ACTIVE = { mainPid: 42, activeState: "active", result: "success", execMainStatus: 0 };

/** What the VM runtime asks for an isolated VM in slot 7. */
const isolatedUnit = (
  launcher: string,
  writableSetup = false,
  slotDirectory = SLOT_DIRECTORY,
): SystemdUnits.TransientUnit => ({
  execStart: vmExecStart([
    launcher,
    ...launcherArguments({
      level: "isolated",
      slot: 7,
      slotDirectory,
      firecracker: `${BINARIES}/firecracker`,
      bwrap: `${BINARIES}/bwrap`,
      writableSetup,
    }),
  ]),
  workingDirectory: slotDirectory,
  // The sandboxed server's own scope: the broker sets no ordering, so it is dropped.
  before: ["app-flatpak-app.f10code.F10Code-1.scope"],
  description: VM_UNIT_DESCRIPTION,
  sandbox: ISOLATED_UNIT_SANDBOX,
});

const brokerUnits = (socket: string | undefined) =>
  SystemdUnits.makeBrokerUnits(
    makeVmBroker(socket === undefined ? Result.fail("no socket") : Result.succeed(socket)),
    { binaries: BINARIES, systemLauncher: SYSTEM_LAUNCHER, slotsDirectory: SLOTS },
  );

const withoutProtocol = (requests: ReadonlyArray<FakeBrokerRequest>) =>
  requests.map(({ protocol, ...request }) => {
    assert.strictEqual(protocol, 1);
    return request;
  });

describe("SystemdUnits through the host VM broker", () => {
  it.live("starts, stops, lists and reads units as the broker's requests", () =>
    Effect.gen(function* () {
      const broker = yield* fakeBroker((request, { send }) => {
        switch (request.op) {
          case "list":
            return send({ type: "units", units: [{ name: UNIT, activeState: "active" }] });
          case "read":
            return send({ type: "unit", state: request.unit === UNIT ? ACTIVE : null });
          default:
            return send({ type: "done" });
        }
      });
      const units = brokerUnits(broker.socket);

      yield* units.startTransient(UNIT, isolatedUnit(`${BINARIES}/f10-vm-launch`));
      yield* units.startTransient(UNIT, isolatedUnit(SYSTEM_LAUNCHER, true));
      yield* units.stop(UNIT);
      yield* units.stop(UNIT, { wait: false });
      assert.deepStrictEqual(yield* units.list("f10-vm-*"), [
        { name: UNIT, activeState: "active" },
      ]);
      assert.deepStrictEqual(yield* units.read(UNIT), ACTIVE);
      assert.strictEqual(yield* units.read("f10-vm-00000000000000ff.service"), undefined);

      assert.deepStrictEqual(withoutProtocol(broker.requests), [
        { op: "start", unit: UNIT, slot: 7, launcher: "app", writableSetup: false },
        { op: "start", unit: UNIT, slot: 7, launcher: "system", writableSetup: true },
        { op: "stop", unit: UNIT, wait: true },
        { op: "stop", unit: UNIT, wait: false },
        { op: "list" },
        { op: "read", unit: UNIT },
        { op: "read", unit: "f10-vm-00000000000000ff.service" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses what the broker can't express, without asking it", () =>
    Effect.gen(function* () {
      const broker = yield* fakeBroker((_request, { send }) => send({ type: "done" }));
      const units = brokerUnits(broker.socket);
      const app = isolatedUnit(`${BINARIES}/f10-vm-launch`);
      const refusals: ReadonlyArray<SystemdUnits.TransientUnit> = [
        {
          ...app,
          execStart: vmExecStart([
            `${BINARIES}/f10-vm-launch`,
            ...launcherArguments({
              level: "contained",
              slotDirectory: SLOT_DIRECTORY,
              firecracker: `${BINARIES}/firecracker`,
              writableSetup: false,
            }),
          ]),
          sandbox: VM_UNIT_SANDBOX,
        },
        isolatedUnit("/home/ada/.var/app/app.f10code.F10Code/data/f10/vm/images/x/f10-vm-launch"),
        { ...app, execStart: { path: "/bin/sh", argv: ["sh", "-c", "id"] } },
        { ...app, workingDirectory: "/home/ada" },
        // A whole, consistent command line, but outside this home's slot 7.
        isolatedUnit(`${BINARIES}/f10-vm-launch`, false, "/home/ada/.f10/userdata/vm/slots/00007"),
        isolatedUnit(`${BINARIES}/f10-vm-launch`, false, `${SLOTS}/00008`),
        { ...app, sandbox: { ...ISOLATED_UNIT_SANDBOX, ReadWritePaths: ["/home/ada"] } },
        { ...app, sandbox: undefined },
        { ...app, description: "Something else" },
      ];
      for (const unit of refusals) {
        const error = yield* Effect.flip(units.startTransient(UNIT, unit));
        assert.strictEqual(error._tag, "SystemdCallError");
        assert.include(error.message, "host VM broker");
      }
      const listed = yield* Effect.flip(units.list("f10-vm-test-*"));
      assert.strictEqual(listed._tag, "SystemdCallError");
      assert.deepStrictEqual(broker.requests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("maps the broker's refusals to systemd's errors", () =>
    Effect.gen(function* () {
      const broker = yield* fakeBroker((request, { send }) => {
        switch (request.op) {
          case "start":
            return send({
              type: "error",
              code: 75,
              message: "the job ended failed",
              method: "StartTransientUnit",
              result: "failed",
            });
          case "stop":
            return send({
              type: "error",
              code: 74,
              message: "access denied",
              method: "StopUnit",
              dbusError: "org.freedesktop.DBus.Error.AccessDenied",
            });
          case "read":
            return send({ type: "error", code: 73, message: "no user manager" });
          default:
            return send({ type: "error", code: 66, message: "slot folder is a symlink" });
        }
      });
      const units = brokerUnits(broker.socket);

      const job = yield* Effect.flip(
        units.startTransient(UNIT, isolatedUnit(`${BINARIES}/f10-vm-launch`)),
      );
      assert.deepInclude(job, { _tag: "SystemdJobError", unit: UNIT, result: "failed" });
      const call = yield* Effect.flip(units.stop(UNIT));
      assert.deepInclude(call, {
        _tag: "SystemdCallError",
        method: "StopUnit",
        unit: UNIT,
        dbusError: "org.freedesktop.DBus.Error.AccessDenied",
      });
      assert.strictEqual((yield* Effect.flip(units.read(UNIT)))._tag, "SystemdConnectError");
      const other = yield* Effect.flip(units.list("f10-vm-*"));
      assert.strictEqual(other._tag, "SystemdCallError");
      assert.include(other.message, "slot folder is a symlink");

      // Never a guess at another protocol, and nothing reaches a missing broker.
      const newer = yield* fakeBroker((_request, { send }) => send({ type: "done" }), {
        protocol: 2,
      });
      const mismatch = yield* Effect.flip(brokerUnits(newer.socket).stop(UNIT));
      assert.strictEqual(mismatch._tag, "SystemdConnectError");
      assert.deepStrictEqual(newer.requests, []);
      const missing = yield* Effect.flip(brokerUnits(`${broker.socket}.missing`).read(UNIT));
      assert.strictEqual(missing._tag, "SystemdConnectError");
      assert.strictEqual(
        (yield* Effect.flip(brokerUnits(undefined).read(UNIT)))._tag,
        "SystemdConnectError",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads the unit when the broker hangs up on a start or stop, which still ran", () =>
    Effect.gen(function* () {
      let state: typeof ACTIVE | null = ACTIVE;
      const broker = yield* fakeBroker((request, { send }) =>
        request.op === "read" ? send({ type: "unit", state }) : Effect.void,
      );
      const units = brokerUnits(broker.socket);
      const unit = isolatedUnit(`${BINARIES}/f10-vm-launch`);

      yield* units.startTransient(UNIT, unit);
      assert.strictEqual((yield* Effect.flip(units.stop(UNIT)))._tag, "SystemdCallError");
      state = null;
      yield* units.stop(UNIT);
      assert.strictEqual(
        (yield* Effect.flip(units.startTransient(UNIT, unit)))._tag,
        "SystemdCallError",
      );
      assert.deepStrictEqual(
        withoutProtocol(broker.requests).map((request) => request.op),
        ["start", "read", "stop", "read", "stop", "read", "start", "read"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("watches a unit, resyncs after the broker hangs up, and ends the watch by closing", () =>
    Effect.gen(function* () {
      const inactive = { ...ACTIVE, mainPid: 0, activeState: "inactive", execMainStatus: 15 };
      let watches = 0;
      const lastClosed = yield* Deferred.make<void>();
      const firstClosed = yield* Deferred.make<void>();
      let closedFirst = false;
      const broker = yield* fakeBroker((_request, { send, closed }) =>
        Effect.gen(function* () {
          watches += 1;
          yield* send({ type: "watching" });
          if (watches === 1) {
            yield* send({ type: "changed", state: ACTIVE });
            yield* send({ type: "removed", state: inactive });
            yield* send({ type: "removed", state: null });
            // Not a watch's answer: the client gives up on this connection and must close it.
            yield* send({ type: "done" });
            yield* Deferred.await(closed);
            yield* Deferred.succeed(firstClosed, undefined);
            return;
          }
          closedFirst = yield* Deferred.isDone(firstClosed);
          yield* send({ type: "changed", state: inactive });
          yield* Deferred.await(closed);
          yield* Deferred.succeed(lastClosed, undefined);
        }),
      );
      const units = brokerUnits(broker.socket);

      const events = yield* Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* units.watch(UNIT);
          return yield* stream.pipe(Stream.take(5), Stream.runCollect);
        }),
      );
      assert.deepStrictEqual(events, [
        { _tag: "Changed", state: ACTIVE },
        { _tag: "Removed", state: inactive },
        { _tag: "Removed", state: undefined },
        { _tag: "Resync" },
        { _tag: "Changed", state: inactive },
      ]);
      yield* Deferred.await(lastClosed).pipe(Effect.timeout("5 seconds"));
      assert.isTrue(closedFirst);
      assert.deepStrictEqual(withoutProtocol(broker.requests), [
        { op: "watch", unit: UNIT },
        { op: "watch", unit: UNIT },
      ]);

      const refused = yield* fakeBroker((_request, { send }) =>
        send({ type: "error", code: 78, message: "not this home's VM" }),
      );
      const error = yield* Effect.flip(Effect.scoped(brokerUnits(refused.socket).watch(UNIT)));
      assert.strictEqual(error._tag, "SystemdConnectError");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("installs the broker for the app and branch the server runs, named safely", () => {
    const info = (name: string, branch: string) =>
      `[Application]\nname=${name}\n\n[Instance]\napp-path=/x\nbranch=${branch}\narch=x86_64\n\n[Context]\nshared=network;\n`;
    assert.deepStrictEqual(
      brokerInstallCommand(Result.succeed(info("app.f10code.F10Code", "nightly"))),
      Result.succeed(
        '"$(flatpak info --show-location app.f10code.F10Code//nightly)/files/libexec/f10-vm/f10-vm-launch" broker install',
      ),
    );
    // Pasted into a shell: no command rather than one that runs something else.
    for (const unsafe of [
      info("app.f10code.F10Code", "x$(id)"),
      info("a;b", "stable"),
      "[Instance]\nbranch=stable\n",
    ]) {
      assert.isTrue(Result.isFailure(brokerInstallCommand(Result.succeed(unsafe))));
    }
    // Under the gateway's fence an unreadable file is not "outside a Flatpak".
    const unreadable = brokerInstallCommand(Result.fail("EACCES"));
    assert.include(
      Result.getOrThrowWith(Result.flip(unreadable), () => new Error("command")),
      "EACCES",
    );
    assert.include(
      Result.getOrThrowWith(
        Result.flip(brokerInstallCommand(undefined)),
        () => new Error("command"),
      ),
      "T3CODE_VM_BROKER_SOCKET",
    );
  });

  it.live("is the VM runtime's host only in sandbox mode, read when the layer is built", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "r" });
      const appDir = path.join(runtimeDir, "app", "a.F");
      yield* fs.makeDirectory(path.join(appDir, "f10-vm-broker"), { recursive: true });
      const broker = yield* fakeBroker(
        (_request, { send }) => send({ type: "unit", state: ACTIVE }),
        {
          socket: path.join(appDir, "f10-vm-broker", "broker.sock"),
        },
      );

      const config = {
        baseDir: "/home/ada/.var/app/app.f10code.F10Code/data/f10",
        stateDir: "/home/ada/.var/app/app.f10code.F10Code/data/f10/userdata",
        settings: Effect.die("unused"),
      };
      const sandboxed = yield* Layer.build(VmHost.layer).pipe(
        Effect.provideService(SandboxMode, true),
        Effect.provideService(VmRuntimeConfig, config),
        Effect.provideService(HostProcess.InFlatpak, true),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_VM_BROKER_SOCKET: path.join(appDir, "f10-vm-broker", "broker.sock"),
          FLATPAK_ID: "a.F",
          XDG_DATA_HOME: "/home/ada/.var/app/app.f10code.F10Code/data",
        }),
      );
      const brokerHost = Context.get(sandboxed, VmLauncherHost).broker;
      // No /.flatpak-info outside a real sandbox, so no command.
      assert.isTrue(brokerHost !== undefined && Result.isFailure(brokerHost.installCommand));
      assert.isUndefined(brokerHost?.otherHome);
      // T3CODE_HOME moved the server's home away from the one the broker was installed for.
      const moved = yield* Layer.build(VmHost.layer).pipe(
        Effect.provideService(SandboxMode, true),
        Effect.provideService(VmRuntimeConfig, { ...config, baseDir: "/home/ada/elsewhere" }),
        Effect.provideService(HostProcess.InFlatpak, true),
        Effect.provideService(HostProcess.Environment, {
          XDG_DATA_HOME: "/home/ada/.var/app/app.f10code.F10Code/data",
        }),
      );
      assert.include(
        Context.get(moved, VmLauncherHost).broker?.otherHome,
        "/home/ada/.var/app/app.f10code.F10Code/data/f10/vm",
      );
      assert.deepStrictEqual(
        yield* Context.get(sandboxed, SystemdUnits.SystemdUnits).read(UNIT),
        ACTIVE,
      );
      assert.strictEqual(broker.requests.length, 1);
      assert.strictEqual(Context.get(sandboxed, VmLauncherHost).binaries, FLATPAK_VM_DIRECTORY);
      assert.notStrictEqual(Context.get(sandboxed, VmSlotHost).slots, makeVmSlots);

      // In a Flatpak the fixed path, never the $XDG_RUNTIME_DIR/app symlink fenced code can replace.
      assert.deepStrictEqual(
        brokerSocket({ FLATPAK_ID: "a.F" }, true),
        Result.succeed("/run/flatpak/app/a.F/f10-vm-broker/broker.sock"),
      );

      // A broker installed by an older version still listens beside the folder: install again.
      const oldAppDir = path.join(runtimeDir, "app", "cz.example.F10Old");
      yield* fs.makeDirectory(oldAppDir, { recursive: true });
      yield* fakeBroker((_request, { send }) => send({ type: "unit", state: ACTIVE }), {
        socket: path.join(oldAppDir, "f10-vm-broker.sock"),
      });
      const stale = yield* Layer.build(VmHost.layer).pipe(
        Effect.provideService(SandboxMode, true),
        Effect.provideService(VmRuntimeConfig, config),
        Effect.provideService(HostProcess.InFlatpak, true),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_VM_BROKER_SOCKET: path.join(oldAppDir, "f10-vm-broker", "broker.sock"),
          FLATPAK_ID: "cz.example.F10Old",
        }),
      );
      const staleBroker = Context.get(stale, VmLauncherHost).broker;
      if (staleBroker === undefined) return assert.fail("no broker");
      const staleError = yield* Effect.flip(staleBroker.probe);
      assert.strictEqual(brokerProblem(staleError, Result.fail("")).problem, "other-version");

      // Outside a Flatpak only an explicit socket is used, never the installed app's broker.
      const devServer = (environment: NodeJS.ProcessEnv) =>
        Layer.build(VmHost.layer).pipe(
          Effect.provideService(SandboxMode, true),
          Effect.provideService(HostProcess.InFlatpak, false),
          Effect.provideService(VmRuntimeConfig, config),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.map((context) => Context.get(context, SystemdUnits.SystemdUnits)),
        );
      const unnamed = yield* devServer({
        XDG_RUNTIME_DIR: runtimeDir,
        FLATPAK_ID: "cz.example.F10Test",
      });
      const refused = yield* Effect.flip(unnamed.read(UNIT));
      assert.include(refused.message, "T3CODE_VM_BROKER_SOCKET");
      assert.strictEqual(broker.requests.length, 1);
      const named = yield* devServer({ T3CODE_VM_BROKER_SOCKET: broker.socket });
      assert.deepStrictEqual(yield* named.read(UNIT), ACTIVE);
      assert.strictEqual(broker.requests.length, 2);

      const host = yield* Layer.build(VmHost.layer).pipe(
        Effect.provideService(VmRuntimeConfig, config),
      );
      assert.isTrue(Option.isSome(Context.getOption(host, SystemdUnits.SystemdUnits)));
      assert.isUndefined(Context.get(host, VmLauncherHost).binaries);
      assert.strictEqual(Context.get(host, VmSlotHost).slots, makeVmSlots);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
