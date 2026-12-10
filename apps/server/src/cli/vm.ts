import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { installJailer, uninstallJailer } from "../vm/VmJailerSetup.ts";

const decoder = new TextDecoder();
const output = (chunk: Uint8Array) => Console.log(decoder.decode(chunk).trimEnd());

const installJailerCommand = Command.make("install-jailer").pipe(
  Command.withDescription(
    "Run with sudo: sets up Firecracker's jailer so your VM threads run jailed. Re-run it to update.",
  ),
  Command.withHandler(() => installJailer(output).pipe(Effect.provide(FetchHttpClient.layer))),
);

const uninstallJailerCommand = Command.make("uninstall-jailer", {
  keepData: Flag.Boolean("keep-data").pipe(
    Flag.withDescription("Keep the jailed VMs' disks in /var/lib/f10-vm/<uid>."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Delete the jailed VMs' disks without asking."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Run with sudo: removes your jailer setup, and your jailed VMs' disks."),
  Command.withHandler(({ keepData, yes }) => uninstallJailer(output, { keepData, yes })),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Set up how VM threads run on this host."),
  Command.withSubcommands([installJailerCommand, uninstallJailerCommand]),
);
