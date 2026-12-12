// @effect-diagnostics nodeBuiltinImport:off - the scripts bake in this account's passwd entry, which they check against `id`; uninstall only checks a root-owned path exists.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  jailerScriptUser,
  jailerUninstallPath,
  renderInstallJailerScript,
} from "@t3tools/vm-firecracker/jailer-script";
import {
  renderInstallLauncherScript,
  renderUninstallLauncherScript,
} from "@t3tools/vm-firecracker/launcher-script";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";

const PIPE = " | sudo sh";

/** How the server's user runs `vm <subcommand>` from a terminal on this host, piped into `sudo sh`. */
const rootSetupCommand = Effect.fnUntraced(function* (subcommand: string) {
  const entry = (yield* HostProcess.Arguments)[1] ?? "";
  // A checkout's server runs from source, and so does its installer: no installed CLI matches it.
  if (!(yield* HostProcess.IsExecutable) && entry.endsWith(".ts")) {
    const node = yield* HostProcess.ExecutablePath;
    return `${hostShellWord("linux", node)} ${hostShellWord("linux", entry)} vm ${subcommand}${PIPE}`;
  }
  const { command } = yield* resolveHostCliCommand(`vm ${subcommand}`);
  return `${command.replace(/^t3 /u, `${CLI_COMMAND} `)}${PIPE}`;
});

/** How the server's user installs the jailer from a terminal on this host: only `sh` runs as root. */
export const installJailerCommand = rootSetupCommand("install-jailer");

/** How the server's user sets up isolated VMs where the host needs root for it (Ubuntu). */
export const installLauncherCommand = rootSetupCommand("install-launcher");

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

const uninstallJailer = Command.make("uninstall-jailer").pipe(
  Command.withDescription(
    "Shows how to remove your jailer setup with the uninstall script its install saved.",
  ),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const user = yield* scriptUser;
      const script = jailerUninstallPath(user.uid);
      if (!NodeFS.existsSync(script)) {
        return yield* new VmJailerScriptError({
          detail: `${script} is missing: the jailer isn't installed for ${user.name}, or was installed by an older F10 Code. Install it with \`${yield* installJailerCommand}\`, which saves it.`,
        });
      }
      return yield* Console.log(
        [
          `Read ${script}, then run it as root:`,
          `  sudo sh ${script}`,
          "It refuses while any jailed VM has a disk: add --yes to delete them, or --keep-data to keep them.",
        ].join("\n"),
      );
    }),
  ),
);

const installLauncher = Command.make("install-launcher").pipe(
  Command.withDescription(
    "Prints a script that sets up isolated VM threads on Ubuntu (the VM launcher, its AppArmor profile, /dev/kvm for every user), to read and pipe into `sudo sh`. Re-run it to update.",
  ),
  Command.withHandler(() => Console.log(renderInstallLauncherScript().trimEnd())),
);

const uninstallLauncher = Command.make("uninstall-launcher").pipe(
  Command.withDescription(
    "Prints the script that removes what `vm install-launcher` set up, to pipe into `sudo sh`.",
  ),
  Command.withHandler(() => Console.log(renderUninstallLauncherScript().trimEnd())),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Set up how VM threads run on this host."),
  Command.withSubcommands([installJailer, uninstallJailer, installLauncher, uninstallLauncher]),
);
