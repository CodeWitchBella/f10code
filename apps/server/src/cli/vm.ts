// @effect-diagnostics nodeBuiltinImport:off - the scripts bake in this account's passwd entry, which they check against `id`.
import * as NodeOS from "node:os";

import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  jailerScriptUser,
  renderInstallJailerScript,
  renderUninstallJailerScript,
} from "@t3tools/vm-firecracker/jailer-script";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";

const PIPE = " | sudo sh";

/** How the server's user installs the jailer from a terminal on this host: only `sh` runs as root. */
export const installJailerCommand = Effect.gen(function* () {
  const entry = (yield* HostProcess.Arguments)[1] ?? "";
  // A checkout's server runs from source, and so does its installer: no installed CLI matches it.
  if (!(yield* HostProcess.IsExecutable) && entry.endsWith(".ts")) {
    const node = yield* HostProcess.ExecutablePath;
    return `${hostShellWord("linux", node)} ${hostShellWord("linux", entry)} vm install-jailer${PIPE}`;
  }
  const { command } = yield* resolveHostCliCommand("vm install-jailer");
  return `${command.replace(/^t3 /u, `${CLI_COMMAND} `)}${PIPE}`;
});

class VmJailerScriptError extends Schema.TaggedError<VmJailerScriptError>()("VmJailerScriptError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const scriptUser = Effect.gen(function* () {
  const info = yield* Effect.try({
    try: () => NodeOS.userInfo(),
    catch: () => new VmJailerScriptError({ detail: "Could not read this account's user entry." }),
  });
  const user = jailerScriptUser({ name: info.username, uid: info.uid, gid: info.gid });
  if (user === undefined) {
    return yield* new VmJailerScriptError({
      detail:
        info.uid === 0
          ? "Run this as the user whose VMs it sets up, without sudo, and pipe what it prints into sudo sh."
          : `The account ${info.username} (uid ${info.uid}, group ${info.gid}) can't have jailed VMs: its name has characters the setup refuses, or its group is root's.`,
    });
  }
  return user;
});

const installJailer = Command.make("install-jailer").pipe(
  Command.withDescription(
    "Prints a script that sets up Firecracker's jailer for your VM threads, to read and pipe into `sudo sh`. Re-run it to update.",
  ),
  Command.withHandler(() =>
    scriptUser.pipe(
      Effect.flatMap((user) => Console.log(renderInstallJailerScript(user).trimEnd())),
    ),
  ),
);

const uninstallJailer = Command.make("uninstall-jailer", {
  keepData: Flag.Boolean("keep-data").pipe(
    Flag.withDescription("Keep the jailed VMs' disks in /var/lib/f10-vm/<uid>."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Delete the jailed VMs' disks without asking."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Prints a script that removes your jailer setup and your jailed VMs' disks, to read and pipe into `sudo sh`.",
  ),
  Command.withHandler(({ keepData, yes }) =>
    scriptUser.pipe(
      Effect.flatMap((user) =>
        Console.log(
          renderUninstallJailerScript(
            user,
            keepData ? "keep" : yes ? "delete" : "refuse",
          ).trimEnd(),
        ),
      ),
    ),
  ),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Set up how VM threads run on this host."),
  Command.withSubcommands([installJailer, uninstallJailer]),
);
