import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as HostCodeFolders from "./hostCodeFolders.ts";

it.effect.each([{ moved: false }, { moved: true }])(
  "folders whose files run as programs take providers:manage, with T3CODE_WORKFLOWS set: $moved",
  ({ moved }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-host-code-" });
      const home = path.join(root, "home");
      const base = path.join(home, ".f10");
      const notes = path.join(home, "notes");
      const workflows = moved ? path.join(notes, "flows") : path.join(base, "workflows");
      for (const folder of [workflows, `${home}/code/app`, `${notes}/.git`, `${notes}/sub`]) {
        yield* fileSystem.makeDirectory(folder, { recursive: true });
      }
      yield* fileSystem.symlink(workflows, `${home}/code/link`);
      yield* fileSystem.symlink(base, `${home}/code/base`);

      const { needsProvidersManage } = yield* HostCodeFolders.make.pipe(
        Effect.provide(ServerConfig.layerTest(home, base)),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: moved ? { T3CODE_WORKFLOWS: workflows } : {} }),
        ),
      );
      const asked = (method: string, payload: object) =>
        needsProvidersManage(method, payload).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      const clone = (destinationPath: string) =>
        asked(WS_METHODS.projectCloneStart, { destinationPath });
      const project = (workspaceRoot: string) =>
        asked(WS_METHODS.projectsMutate, {
          type: "project.create",
          commandId: "command",
          projectId: "project",
          title: "Project",
          workspaceRoot,
        });

      for (const target of [
        workflows,
        `${workflows}/new/deep`,
        `${home}/code/link`,
        `${home}/code/link/new`,
        `${home}/code/base/new`,
        "~/.config/new",
        `${home}/code/.hidden/new`,
      ]) {
        assert.isTrue(yield* clone(target), target);
      }
      for (const target of [workflows, `${home}/code/link`, home, path.dirname(workflows)]) {
        assert.isTrue(yield* project(target), target);
      }
      assert.equal(yield* asked(WS_METHODS.vcsPull, { cwd: `${notes}/sub` }), moved);

      for (const target of [`${home}/code/new`, `${root}/elsewhere/new`, `${base}/projects/new`]) {
        assert.isFalse(yield* clone(target), target);
      }
      assert.isFalse(yield* project(`${home}/code/app`));
      assert.isFalse(yield* asked(WS_METHODS.vcsPull, { cwd: `${home}/code/app` }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
