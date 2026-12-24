/**
 * What this server's VM host checks answer, as JSON on stdout. The gateway's fence test
 * (`nix/f10-rtc-native/gateway/tests/fence.rs`) runs it as Node behind the real fence:
 * `fenceChecks.testkit.ts <scratch folder> <system launcher> <own launcher's folder> <VM uid>`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { VmHostFilesSource } from "@t3tools/host-files/manifest";
import { TEST_VM_HOST_FILES } from "@t3tools/host-files/testing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { HostCommand, hostExecutables } from "./hostCommand.ts";
import { findLauncher, VmLauncherHost } from "./launcher.ts";
import { makeVmAccess } from "./vmAccess.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const checks = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [scratch = "", systemLauncher = "", images = "", vmUidText = ""] =
    (yield* HostProcess.Arguments).slice(2);
  const owner = (yield* HostProcess.UserId) ?? 0;
  const vmUid = Number(vmUidText);
  const found = yield* findLauncher(images).pipe(
    Effect.provideService(VmLauncherHost, { systemLauncher, systemOwner: 0 }),
    Effect.provideService(VmHostFilesSource, Effect.succeed(TEST_VM_HOST_FILES)),
  );

  const slot = path.join(scratch, "slot");
  const run = path.join(slot, "run");
  yield* fs.makeDirectory(run, { recursive: true });
  const files = {
    directory: slot,
    hibernation: path.join(slot, "hibernation"),
    readWrite: [],
    run,
  };
  const access = yield* makeVmAccess("/usr/bin/setfacl");
  const message = (error: { readonly message: string }) => error.message;
  const grant = yield* access
    .grantVm(files, { owner, vmUid })
    .pipe(Effect.flip, Effect.map(message), Effect.option);
  const host = yield* HostCommand;
  const acl = () =>
    host
      .run([["/usr/bin/getfacl", "-cpn", run]])
      .pipe(Effect.map((answer) => (answer.type === "exited" ? answer.stdout : answer.type)));
  const granted = yield* acl();
  const revoke = yield* access
    .revokeVm(files)
    .pipe(Effect.flip, Effect.map(message), Effect.option);

  yield* Console.log(
    yield* encode({
      // The control: what a plain stat says behind the fence.
      ownerSeen: Option.getOrNull((yield* fs.stat(systemLauncher)).uid),
      systemRejected: found.systemRejected ?? null,
      systemUnchecked: found.systemUnchecked,
      probe: found.probe ?? null,
      grant: Option.getOrNull(grant),
      granted,
      revoke: Option.getOrNull(revoke),
      revoked: yield* acl(),
      executables: (yield* hostExecutables()) ?? null,
    }),
  );
});

NodeRuntime.runMain(checks.pipe(Effect.provide(NodeServices.layer)));
