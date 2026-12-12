import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  renderInstallLauncherScript,
  renderUninstallLauncherScript,
} from "@t3tools/vm-firecracker/launcher-script";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";

const PIPE = " | sudo sh";

declare const __T3CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;

/** The apt track of this server's release; a checkout's (undefined) follows nightly. */
const aptTrack = () =>
  typeof __T3CODE_BUILD_CHANNEL__ !== "undefined" && __T3CODE_BUILD_CHANNEL__ === "latest"
    ? "stable"
    : "nightly";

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

/** How the server's user sets up isolated VMs where the host needs root for it (Ubuntu). */
export const installLauncherCommand = rootSetupCommand("install-launcher");

const installLauncher = Command.make("install-launcher").pipe(
  Command.withDescription(
    "Prints a script that sets up isolated VM threads on Ubuntu and Debian, to read and pipe into `sudo sh`: it adds F10 Code's apt repository and installs the f10code-vm-launcher package (the VM launcher, its AppArmor profile, /dev/kvm for every user), which apt upgrade then keeps current.",
  ),
  Command.withHandler(() => Console.log(renderInstallLauncherScript(aptTrack()).trimEnd())),
);

const uninstallLauncher = Command.make("uninstall-launcher").pipe(
  Command.withDescription(
    "Prints the script that removes the f10code-vm-launcher package, to pipe into `sudo sh`. F10 Code's apt repository stays configured.",
  ),
  Command.withHandler(() => Console.log(renderUninstallLauncherScript().trimEnd())),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Set up how VM threads run on this host."),
  Command.withSubcommands([installLauncher, uninstallLauncher]),
);
