import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, VmId } from "@t3tools/contracts";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VmThreadWorkspace from "./VmThreadWorkspace.ts";

const threadId = ThreadId.make("thread-vm");
const vmId = VmId.make(threadId);
const guestTranscript = "/home/agent/.claude/projects/-workspace/session.jsonl";

const layer = VmThreadWorkspace.layer.pipe(
  Layer.provideMerge(VmRuntimeFake.layer()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "gives a fresh disk the thread's branch and the mirror, again after the VM is deleted",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
      const mirror = path.join(baseDir, "vm", "mirrors", threadId);
      yield* fileSystem.makeDirectory(path.join(mirror, "projects", "-workspace"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(mirror, "projects", "-workspace", "session.jsonl"),
        "{}\n",
      );

      const provisioned = () =>
        Effect.gen(function* () {
          const calls = yield* fake.calls;
          const execs = calls.flatMap((call) => (call.type === "exec" ? [call.command] : []));
          assert.include(execs.at(-2) ?? [], "t3/vm-thread");
          assert.deepEqual(execs.at(-1), ["sync"]);
          assert.isTrue(fake.guestFiles(vmId).has(guestTranscript));
        });

      yield* workspace.prepare({ threadId, vmId, branch: "t3/vm-thread", folder: "/workspace" });
      yield* provisioned();

      yield* (yield* VmRuntime).delete(vmId);
      assert.isFalse(fake.guestFiles(vmId).has(guestTranscript));
      const handle = yield* workspace.prepare({
        threadId,
        vmId,
        branch: "t3/vm-thread",
        folder: "/workspace",
      });
      assert.isTrue(handle.createdDisk);
      yield* provisioned();
      assert.isTrue(yield* fileSystem.exists(mirror));

      // Refused before the VM boots, so no disk is created for nothing.
      const branchless = ThreadId.make("thread-vm-no-branch");
      const error = yield* Effect.flip(
        workspace.prepare({
          threadId: branchless,
          vmId: VmId.make(branchless),
          branch: null,
          folder: "/workspace",
        }),
      );
      assert.equal(error._tag, "VmThreadNoBranchError");
      assert.deepEqual(
        (yield* fake.calls).filter((call) => call.vmId === VmId.make(branchless)),
        [],
      );
    }).pipe(Effect.provide(layer)),
);
