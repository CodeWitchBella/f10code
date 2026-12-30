import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import { makeVmBroker } from "./vmBroker.ts";
import { fakeBroker } from "./vmBroker.testkit.ts";
import { brokerSlotHost, makeVmSlots, SLOT_MAP_FILE } from "./vmSlots.ts";

const VM = "0123456789abcdef";

/**
 * A home whose launcher runs `script` for `slot`, logging each call's arguments; the real
 * allocator is `nix/f10-vm-launch/src/slots.rs`, tested there.
 */
const setup = Effect.fnUntraced(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
  const mapDirectory = path.join(root, "state");
  const slotsDirectory = path.join(root, "vm", "slots");
  const log = path.join(root, "calls");
  const runtimeDirectory = path.join(root, "run");
  const launcher = path.join(root, "f10-vm-launch");
  yield* fs.writeFileString(
    launcher,
    `#!/bin/sh\necho "$XDG_RUNTIME_DIR $@" >> ${log}\n${script}\n`,
    {
      mode: 0o755,
    },
  );
  const slots = yield* makeVmSlots({
    mapDirectory,
    slotsDirectory,
    launcher: Effect.succeed(launcher),
    runtimeDirectory,
  });
  const calls = fs.readFileString(log).pipe(
    Effect.map((text) => text.trim().split("\n")),
    Effect.orElseSucceed((): Array<string> => []),
  );
  return { fs, path, slots, mapDirectory, slotsDirectory, runtimeDirectory, calls };
});

describe("vmSlots", () => {
  it.live("asks the launcher for a slot, and reads the map for one whose folder exists", () =>
    Effect.gen(function* () {
      // As `slot allocate` does: the folder, the map entry, the slot on stdout.
      const { fs, path, slots, mapDirectory, slotsDirectory, runtimeDirectory, calls } =
        yield* setup(
          `mkdir -p "$4" "$6/00003"
printf '{"version":1,"slots":{"%s":{"slot":3,"slotsDirectory":"%s","unit":"f10-vm-%s.service"},"00000000000000bb":{"slot":4,"slotsDirectory":"/elsewhere"}}}' "$8" "$6" "$8" > "$4/${SLOT_MAP_FILE}"
echo 3`,
        );
      assert.equal(yield* slots.slotFor(VM), 3);
      assert.deepEqual(yield* calls, [
        `${runtimeDirectory} slot allocate --map ${mapDirectory} --slots-dir ${slotsDirectory} --vm ${VM}`,
      ]);
      // Held, with its folder: no launcher run.
      assert.equal(yield* slots.slotFor(VM), 3);
      assert.equal((yield* calls).length, 1);
      // Only this home's VMs.
      assert.deepEqual([...(yield* slots.read)], [[VM, 3]]);
      assert.isTrue(Option.isNone(yield* slots.lookup("00000000000000bb")));
      // Its folder gone, the launcher makes it again.
      yield* fs.remove(path.join(slotsDirectory, "00003"));
      assert.equal(yield* slots.slotFor(VM), 3);
      assert.equal((yield* calls).length, 2);

      yield* slots.freeSlot(VM);
      assert.equal(
        (yield* calls)[2],
        `${runtimeDirectory} slot release --map ${mapDirectory} --slots-dir ${slotsDirectory} --vm ${VM}`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says why the launcher gave no slot", () =>
    Effect.gen(function* () {
      const failure = Effect.fnUntraced(function* (script: string) {
        const { slots } = yield* setup(script);
        return yield* Effect.flip(slots.slotFor(VM));
      });
      assert.equal((yield* failure("exit 77")).reason, "full");
      assert.equal((yield* failure("exit 76")).reason, "unreadable");
      const refused = yield* failure("echo 'f10-vm-launch: unknown subcommand slot' >&2; exit 64");
      assert.equal(refused.reason, "launcher");
      assert.include(refused.message, "unknown subcommand slot");
      assert.equal((yield* failure("echo nonsense")).reason, "launcher");
      // A release never fails a delete: the next allocation drops what it left.
      const { slots: failing } = yield* setup("exit 71");
      yield* failing.freeSlot(VM);
      const missing = yield* makeVmSlots({
        mapDirectory: "/nonexistent",
        slotsDirectory: "/nonexistent",
        launcher: Effect.succeed("/nonexistent/f10-vm-launch"),
        runtimeDirectory: undefined,
      });
      assert.equal((yield* Effect.flip(missing.slotFor(VM))).reason, "launcher");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never reads an unreadable map as empty", () =>
    Effect.gen(function* () {
      const { fs, path, slots, mapDirectory, calls } = yield* setup("echo 0");
      yield* fs.makeDirectory(mapDirectory);
      yield* fs.writeFileString(path.join(mapDirectory, SLOT_MAP_FILE), "{");
      assert.equal((yield* Effect.flip(slots.read)).reason, "unreadable");
      assert.equal((yield* Effect.flip(slots.slotFor(VM))).reason, "unreadable");
      assert.deepEqual(yield* calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("vmSlots through the host VM broker", () => {
  it.live("reads the broker's home, and asks it for a slot and to free one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const slotsDirectory = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" }),
        "slots",
      );
      const held = new Map([["00000000000000bb", 4]]);
      const broker = yield* fakeBroker((request, { send }) =>
        Effect.gen(function* () {
          const vm = String(request.unit).slice("f10-vm-".length, -".service".length);
          switch (request.op) {
            case "slots":
              return yield* send({
                type: "slots",
                slots: [...held].map(([id, slot]) => ({ unit: `f10-vm-${id}.service`, slot })),
              });
            case "allocate":
              // As the broker does: the folder, then the map entry.
              yield* fs.makeDirectory(path.join(slotsDirectory, "00003"), { recursive: true });
              held.set(vm, 3);
              return yield* send({ type: "slot", slot: 3 });
            default:
              return yield* send({ type: "error", code: 71, message: "the map lock was held" });
          }
        }).pipe(Effect.orDie),
      );
      const slots = yield* brokerSlotHost(makeVmBroker(Result.succeed(broker.socket))).slots({
        mapDirectory: "/unused",
        slotsDirectory,
        launcher: Effect.die("no launcher runs"),
        runtimeDirectory: undefined,
      });

      assert.equal(yield* slots.slotFor(VM), 3);
      // Held, with its folder: no allocation.
      assert.equal(yield* slots.slotFor(VM), 3);
      assert.deepEqual(
        [...(yield* slots.read)],
        [
          ["00000000000000bb", 4],
          [VM, 3],
        ],
      );
      assert.isTrue(Option.isSome(yield* slots.lookup("00000000000000bb")));
      // A release never fails a delete.
      yield* slots.freeSlot(VM);
      assert.deepEqual(
        broker.requests.map(({ op, unit }) => [op, unit]),
        [
          ["slots", undefined],
          ["allocate", `f10-vm-${VM}.service`],
          ["slots", undefined],
          ["slots", undefined],
          ["slots", undefined],
          ["release", `f10-vm-${VM}.service`],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says why the broker gave no slot", () =>
    Effect.gen(function* () {
      const failure = Effect.fnUntraced(function* (code: number, op = "allocate") {
        const broker = yield* fakeBroker((request, { send }) =>
          request.op === op
            ? send({ type: "error", code, message: `refused with ${code}` })
            : send({ type: "slots", slots: [] }),
        );
        const slots = yield* brokerSlotHost(makeVmBroker(Result.succeed(broker.socket))).slots({
          mapDirectory: "/unused",
          slotsDirectory: "/nonexistent",
          launcher: Effect.die("no launcher runs"),
          runtimeDirectory: undefined,
        });
        return yield* Effect.flip(slots.slotFor(VM));
      });
      assert.equal((yield* failure(77)).reason, "full");
      assert.equal((yield* failure(76, "slots")).reason, "unreadable");
      const elsewhere = yield* failure(79);
      assert.equal(elsewhere.reason, "launcher");
      assert.include(elsewhere.message, "refused with 79");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
