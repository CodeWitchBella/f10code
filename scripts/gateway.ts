#!/usr/bin/env node
// `vp run gateway`: builds this checkout's dev f10-gateway (`run --dev` compiled in) with Nix and
// links it at DEV_GATEWAY_OUT_LINK (gitignored), where `vp run dev` and the dev CLI find it.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEV_GATEWAY, DEV_GATEWAY_OUT_LINK } from "@t3tools/host-files/manifest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hasNix, repositoryRoot, VmHostFilesError } from "./lib/vm-host-files.ts";

const gateway = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") {
    return yield* new VmHostFilesError({
      detail: `f10-gateway runs on Linux only (this host is ${platform}); dev servers here run without it.`,
    });
  }
  if (!(yield* hasNix)) {
    return yield* new VmHostFilesError({
      detail:
        "The dev gateway is built with Nix, which isn't installed (https://nixos.org/download).",
    });
  }
  const outLink = yield* path.fromFileUrl(DEV_GATEWAY_OUT_LINK);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "nix",
      [
        "build",
        `path:${path.join(yield* repositoryRoot, "nix")}#f10-gateway-dev`,
        "--out-link",
        outLink,
        "--print-build-logs",
      ],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
    ),
  );
  const exitCode = yield* child.exitCode;
  if (Number(exitCode) !== 0) {
    return yield* new VmHostFilesError({ detail: `nix build exited with ${exitCode}` });
  }
  yield* Console.log(`Dev gateway\n  ${yield* path.fromFileUrl(DEV_GATEWAY)}`);
}).pipe(Effect.scoped);

gateway.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
