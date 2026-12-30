import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  changedHibernationInputs,
  encodeHibernationInputs,
  hibernationInputs,
} from "./hibernationInputs.ts";
import { BOOT_ARGS, SETUP_LAYER_BOOT_ARGS } from "./firecracker.ts";

describe("hibernationInputs", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("finds every input a cold boot would use differently", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hibernation-inputs-" });
        const file = (name: string) => path.join(directory, name);
        for (const name of [
          "firecracker",
          "vmlinux",
          "rootfs.ext4",
          "layer",
          "agent.sqfs",
          "2.1.0.sqfs",
        ]) {
          yield* fs.writeFileString(file(name), name);
        }
        const input: Parameters<typeof hibernationInputs>[0] = {
          firecracker: file("firecracker"),
          kernel: file("vmlinux"),
          rootfs: file("rootfs.ext4"),
          layer: file("layer"),
          agent: file("agent.sqfs"),
          setup: undefined,
          setupHome: undefined,
          claude: file("2.1.0.sqfs"),
          userConfig: undefined,
          dataDisk: file("data.ext4"),
          vsockPath: "/run/t3/v.sock",
          bootArgs: BOOT_ARGS,
          vcpuCount: 2,
          memoryMib: 1024,
        };
        const recorded = yield* hibernationInputs(input).pipe(
          Effect.flatMap(encodeHibernationInputs),
        );
        const changed = (next: Parameters<typeof hibernationInputs>[0]) =>
          hibernationInputs(next).pipe(
            Effect.flatMap((current) => changedHibernationInputs(recorded, current)),
          );

        assert.deepStrictEqual(yield* changed(input), []);
        assert.deepStrictEqual(yield* changed({ ...input, memoryMib: 2048, vcpuCount: 4 }), [
          "vcpuCount",
          "memoryMib",
        ]);
        assert.deepStrictEqual(yield* changed({ ...input, vsockPath: "/run/other/v.sock" }), [
          "vsockPath",
        ]);
        assert.deepStrictEqual(yield* changed({ ...input, claude: undefined }), ["claude"]);
        // The user's config changed, or the setting handing it was turned on.
        assert.deepStrictEqual(yield* changed({ ...input, userConfig: file("layer") }), [
          "userConfig",
        ]);
        assert.deepStrictEqual(
          yield* changed({ ...input, setup: file("layer"), bootArgs: SETUP_LAYER_BOOT_ARGS }),
          ["setup", "bootArgs"],
        );
        // Recorded before setup images, their homes and user config drives: booted without them.
        const {
          setup: _setup,
          setupHome: _setupHome,
          userConfig: _userConfig,
          ...older
        } = JSON.parse(recorded);
        assert.deepStrictEqual(
          yield* changedHibernationInputs(JSON.stringify(older), yield* hibernationInputs(input)),
          [],
        );
        // Recorded before the data disk took discards and nested virtualization was hidden: its
        // snapshot keeps the device and CPUID it booted with.
        const {
          dataDiskDiscard: _dataDiskDiscard,
          nestedVirtualization: _nestedVirtualization,
          ...beforeBoth
        } = JSON.parse(recorded);
        assert.deepStrictEqual(
          yield* changedHibernationInputs(
            JSON.stringify(beforeBoth),
            yield* hibernationInputs(input),
          ),
          ["dataDiskDiscard", "nestedVirtualization"],
        );
        // A thread's hard link is the file it links.
        yield* fs.link(file("vmlinux"), file("vmlinux.link"));
        assert.deepStrictEqual(yield* changed({ ...input, kernel: file("vmlinux.link") }), []);
        // A server update brings another agent build, in a drive of its own.
        assert.deepStrictEqual(yield* changed({ ...input, agent: file("2.1.0.sqfs") }), ["agent"]);
        assert.deepStrictEqual(
          yield* changed(input).pipe(Effect.provideService(HostProcess.KernelRelease, "6.0.0")),
          ["hostKernel"],
        );

        // An image update lands by rename; the server may also remove a Claude drive.
        yield* fs.writeFileString(file("rootfs.ext4.new"), "rootfs.ext4");
        yield* fs.rename(file("rootfs.ext4.new"), file("rootfs.ext4"));
        yield* fs.remove(file("2.1.0.sqfs"));
        assert.deepStrictEqual(yield* changed(input), ["rootfs", "claude"]);

        for (const unreadable of ["", "{}", "not json"]) {
          const current = yield* hibernationInputs(input);
          assert.deepStrictEqual(yield* changedHibernationInputs(unreadable, current), ["record"]);
        }
      }).pipe(Effect.scoped),
    );
  });
});
