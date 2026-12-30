import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { findHostTool } from "./availability.ts";
import { GUEST_AGENT_BUILD_PATH, makeGuestAgentDrives } from "./guestAgentDrive.ts";

const prerequisites = await Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binary = path.join(
    yield* path.fromFileUrl(new URL("../../..", import.meta.url)),
    GUEST_AGENT_BUILD_PATH,
  );
  const mksquashfs = yield* findHostTool("mksquashfs", (yield* HostProcess.Environment).PATH);
  return (yield* fs.exists(binary)) ? mksquashfs : undefined;
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

describe.skipIf(prerequisites === undefined)("guest agent drives", () => {
  it.effect("squashes the agent once into a read-only drive named by its hash", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-drives-" }),
        "agents",
      );
      const drives = yield* makeGuestAgentDrives(directory);
      const drive = yield* drives.ensure(prerequisites!);
      assert.match(path.basename(drive), /^[0-9a-f]{16}\.sqfs$/u);
      assert.strictEqual((yield* fs.stat(drive)).mode & 0o777, 0o444);
      assert.strictEqual(yield* drives.ensure(prerequisites!), drive);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [path.basename(drive)]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
