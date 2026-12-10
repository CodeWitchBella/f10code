/**
 * `vm install-jailer` and `vm uninstall-jailer`: the jailed mode's per-user host setup, run with
 * sudo by the user whose VMs it jails. The installer downloads and checks the pinned release
 * itself: the jailer runs as root, and a copy from the user's files could have been swapped by
 * any of their processes.
 */
import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { downloadFirecrackerRelease, type GuestImageOutput } from "@t3tools/vm-firecracker/image";
import {
  BUS_POLICY_FILE,
  JAILED_STORES,
  jailedRoot,
  jailedUnitTemplate,
  jailerVersion,
  polkitRulesFile,
  renderBusPolicy,
  renderJailedUnit,
  renderPolkitRules,
  renderSelinuxModule,
  SELINUX_MODULE,
  SELINUX_MODULE_FILE,
  selinuxEnabled,
  VmJailerHost,
} from "@t3tools/vm-firecracker/jailer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { hostShellWord, resolveRootCliCommand } from "../cli/invocation.ts";

/** How the server's user runs the installer from a terminal on this host. */
export const installJailerCommand = Effect.gen(function* () {
  const entry = (yield* HostProcess.Arguments)[1] ?? "";
  // A checkout's server runs from source, and so does its installer: no installed CLI matches it.
  if (!(yield* HostProcess.IsExecutable) && entry.endsWith(".ts")) {
    const node = yield* HostProcess.ExecutablePath;
    return `sudo ${hostShellWord("linux", node)} ${hostShellWord("linux", entry)} vm install-jailer`;
  }
  const command = yield* resolveRootCliCommand("vm install-jailer");
  return command.replace(/(?<=^sudo (?:env "PATH=\$PATH" )?)t3 /u, `${CLI_COMMAND} `);
});

export class VmJailerSetupError extends Schema.TaggedError<VmJailerSetupError>()(
  "VmJailerSetupError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface SudoUser {
  readonly uid: number;
  readonly gid: number;
  readonly name: string;
}

const NUMBER = /^[1-9]\d{0,9}$/u;
// polkit matches the name as a string; anything a shell or the rules file would read differently
// is refused rather than escaped.
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}\$?$/u;

/** The user sudo ran the command for, from what sudo sets; never root. */
export const sudoUser = (environment: {
  readonly SUDO_UID?: string | undefined;
  readonly SUDO_GID?: string | undefined;
  readonly SUDO_USER?: string | undefined;
}): SudoUser | undefined => {
  const { SUDO_UID: uid, SUDO_GID: gid, SUDO_USER: name } = environment;
  if (uid === undefined || gid === undefined || name === undefined) return undefined;
  if (!NUMBER.test(uid) || !NUMBER.test(gid) || !USER_NAME.test(name) || name === "root") {
    return undefined;
  }
  return { uid: Number(uid), gid: Number(gid), name };
};

/** One thing the installer makes, in order; the per-user `VERSION`, which vouches for the rest, last. */
export type SetupStep =
  | {
      readonly kind: "directory";
      readonly path: string;
      readonly owner: number;
      readonly group: number;
      readonly mode: number;
    }
  | { readonly kind: "file"; readonly path: string; readonly content: string }
  | { readonly kind: "binary"; readonly path: string; readonly source: "jailer" | "firecracker" }
  /** Loads the policy module from `path`, written by an earlier step; a reload replaces it. */
  | { readonly kind: "selinux-module"; readonly path: string };

type Host = typeof VmJailerHost.Service;

export const installPlan = (
  host: Host,
  user: SudoUser,
  options: { readonly selinux: boolean },
): ReadonlyArray<SetupStep> => {
  const root = jailedRoot(host.stateRoot, user.uid);
  const selinuxModule = `${host.libexec}/${SELINUX_MODULE_FILE}`;
  const rootDirectory = (path: string): SetupStep => ({
    kind: "directory",
    path,
    owner: host.owner,
    group: host.owner,
    mode: 0o755,
  });
  return [
    rootDirectory(host.libexec),
    { kind: "binary", path: `${host.libexec}/jailer`, source: "jailer" },
    // The jailer names the jail after the exec file's name, which must be exactly this.
    { kind: "binary", path: `${host.libexec}/firecracker`, source: "firecracker" },
    { kind: "file", path: `${host.libexec}/VERSION`, content: jailerVersion() },
    rootDirectory(host.stateRoot),
    rootDirectory(root),
    // Root's: a user who owned it could swap a thread directory for a symlink before the jailer,
    // as root, chowns it.
    rootDirectory(`${root}/threads`),
    ...JAILED_STORES.map((store): SetupStep => ({
      kind: "directory",
      path: `${root}/${store}`,
      owner: user.uid,
      group: user.gid,
      mode: 0o700,
    })),
    {
      kind: "file",
      path: `${host.systemdDirectory}/${jailedUnitTemplate(user.uid)}`,
      content: renderJailedUnit(user),
    },
    {
      kind: "file",
      path: `${host.polkitDirectory}/${polkitRulesFile(user.uid)}`,
      content: renderPolkitRules({ uid: user.uid, user: user.name }),
    },
    {
      kind: "file",
      path: `${host.busPolicyDirectory}/${BUS_POLICY_FILE}`,
      content: renderBusPolicy(),
    },
    ...(options.selinux
      ? ([
          { kind: "file", path: selinuxModule, content: renderSelinuxModule() },
          { kind: "selinux-module", path: selinuxModule },
        ] satisfies ReadonlyArray<SetupStep>)
      : []),
    { kind: "file", path: `${root}/VERSION`, content: jailerVersion() },
  ];
};

const setupError = (detail: string) => (cause: unknown) =>
  new VmJailerSetupError({ detail, cause });

/**
 * The installer runs as root, often with the user's PATH (`sudo env "PATH=$PATH"`), so every tool
 * it runs is named by its path, and finds its own helpers (tar's gzip) only in the system's.
 * `/usr/bin` and `/usr/sbin` hold them on Fedora and on Ubuntu alike.
 */
const SYSTEM_PATH = "/usr/bin:/usr/sbin";
const tool = {
  id: "/usr/bin/id",
  systemctl: "/usr/bin/systemctl",
  busctl: "/usr/bin/busctl",
  restorecon: "/usr/sbin/restorecon",
  semodule: "/usr/sbin/semodule",
  runuser: "/usr/sbin/runuser",
  find: "/usr/bin/find",
  rmdir: "/usr/bin/rmdir",
} as const;
const systemCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly stdout?: "inherit" },
) =>
  ChildProcess.make(command, args, {
    env: { PATH: SYSTEM_PATH },
    // Wherever sudo ran, which the user may not be able to enter once runuser drops to them.
    cwd: "/",
    stdin: "ignore",
    ...(options?.stdout === undefined
      ? {}
      : { stdout: options.stdout, stderr: "inherit" as const }),
  });

/** Runs an admin command with its output on the terminal. */
const run = Effect.fn("VmJailerSetup.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const shown = [command, ...args].join(" ");
  const exitCode = yield* spawner
    .exitCode(systemCommand(command, args, { stdout: "inherit" }))
    .pipe(Effect.mapError(setupError(`Could not run \`${shown}\`.`)));
  if (exitCode !== 0) {
    return yield* new VmJailerSetupError({ detail: `\`${shown}\` exited with ${exitCode}.` });
  }
});

/** Makes each step, replacing what an older install left; never follows a symlink it finds. */
export const applyPlan = Effect.fn("VmJailerSetup.applyPlan")(function* (
  host: Host,
  plan: ReadonlyArray<SetupStep>,
  binaries: { readonly jailer: string; readonly firecracker: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const step of plan) {
    if (step.kind === "selinux-module") {
      yield* run(tool.semodule, ["-i", step.path]);
      continue;
    }
    const failed = setupError(`Could not write ${step.path}.`);
    if (step.kind === "directory") {
      const found = yield* fs.lstat(step.path).pipe(Effect.option);
      if (found._tag === "Some" && found.value.type !== "Directory") {
        return yield* new VmJailerSetupError({ detail: `${step.path} is not a directory.` });
      }
      if (found._tag === "None") {
        yield* fs.makeDirectory(step.path, { mode: step.mode }).pipe(Effect.mapError(failed));
      }
      yield* fs.chown(step.path, step.owner, step.group).pipe(Effect.mapError(failed));
      yield* fs.chmod(step.path, step.mode).pipe(Effect.mapError(failed));
      continue;
    }
    // Written beside the target and renamed over it, so a reader never sees half of it.
    const pending = path.join(path.dirname(step.path), `.${path.basename(step.path)}.f10-new`);
    yield* Effect.gen(function* () {
      yield* fs.remove(pending, { force: true });
      if (step.kind === "binary") yield* fs.copyFile(binaries[step.source], pending);
      else yield* fs.writeFileString(pending, step.content);
      yield* fs.chown(pending, host.owner, host.owner);
      yield* fs.chmod(pending, step.kind === "binary" ? 0o755 : 0o644);
      yield* fs.rename(pending, step.path);
    }).pipe(Effect.mapError(failed));
  }
});

/** systemd reads the unit, and the bus its policy, only when told to. */
const reloadManagers = Effect.gen(function* () {
  yield* run(tool.systemctl, ["daemon-reload"]);
  yield* run(tool.busctl, [
    "call",
    "org.freedesktop.DBus",
    "/org/freedesktop/DBus",
    "org.freedesktop.DBus",
    "ReloadConfig",
  ]);
});

/** Root, run for a user by sudo; refuses anything else. */
const requireSudo = Effect.gen(function* () {
  const host = yield* VmJailerHost;
  if ((yield* HostProcess.UserId) !== host.owner) {
    return yield* new VmJailerSetupError({
      detail: "Run this with sudo, as the user whose VMs it sets up.",
    });
  }
  const user = sudoUser(yield* HostProcess.Environment);
  if (user === undefined) {
    return yield* new VmJailerSetupError({
      detail:
        "Run this with sudo from the account whose VMs it sets up, not as root itself: sudo names that user in SUDO_USER, SUDO_UID and SUDO_GID.",
    });
  }
  // The polkit rule names the user, the unit their uid and gid: all must be the same account's.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolve = (flag: "-u" | "-g") =>
    spawner.string(systemCommand(tool.id, [flag, "--", user.name])).pipe(
      Effect.map((out) => out.trim()),
      Effect.orElseSucceed(() => ""),
    );
  if ((yield* resolve("-u")) !== String(user.uid) || (yield* resolve("-g")) !== String(user.gid)) {
    return yield* new VmJailerSetupError({
      detail: `SUDO_USER ${user.name} is not uid ${user.uid} with group ${user.gid}.`,
    });
  }
  return { host, user };
});

const say = (output: GuestImageOutput) => (line: string) =>
  output(new TextEncoder().encode(`${line}\n`));

/**
 * Installs or updates the setup for the user sudo runs it for, and prints what it wrote.
 * Idempotent: every file is replaced, every folder's owner and mode set again.
 */
export const installJailer = Effect.fn("VmJailerSetup.install")(function* (
  output: GuestImageOutput,
) {
  const fs = yield* FileSystem.FileSystem;
  const { host, user } = yield* requireSudo;
  const print = say(output);
  const download = yield* fs
    .makeTempDirectoryScoped({ prefix: "f10-vm-jailer-" })
    .pipe(Effect.mapError(setupError("Could not make a download folder.")));
  const binaries = yield* downloadFirecrackerRelease(download, output).pipe(
    Effect.mapError(setupError("Could not download the pinned Firecracker release.")),
  );
  const plan = installPlan(host, user, { selinux: yield* selinuxEnabled() });
  yield* applyPlan(host, plan, binaries);
  // Only what root owns, and never recursively: the user's folders hold whatever they put there.
  if (yield* fs.exists(tool.restorecon).pipe(Effect.orElseSucceed(() => false))) {
    yield* run(tool.restorecon, [
      "--",
      ...plan
        .filter(
          (step) =>
            step.kind === "file" ||
            step.kind === "binary" ||
            (step.kind === "directory" && step.owner === host.owner),
        )
        .map((step) => step.path),
    ]);
  }
  yield* reloadManagers;
  yield* print(`Set up jailed VMs for ${user.name} (uid ${user.uid}):`);
  for (const step of plan) {
    if (step.kind === "selinux-module") {
      yield* print(`  SELinux policy module ${SELINUX_MODULE}`);
      continue;
    }
    const owner = step.kind === "directory" && step.owner === user.uid ? user.name : "root";
    yield* print(`  ${step.path}  (${owner})`);
  }
  yield* print(
    "VMs start jailed from their next start, and F10 Code now refuses to run them unjailed.",
  );
}, Effect.scoped);

/**
 * What uninstalling removes, in order: the polkit rule before the unit template, which it vouches
 * for, and before the SELinux module its check needs. The user's folders are emptied as the user, so a link swapped in mid-walk is followed with
 * their rights only; root then removes the emptied folders by name, under parents only it writes.
 */
export const uninstallPlan = (
  host: Host,
  user: SudoUser,
  input: {
    readonly keepData: boolean;
    /** The thread folders in the root's `threads`. */
    readonly threads: ReadonlyArray<string>;
    /** Whether other users' setups still use the binaries, the bus policy and the module. */
    readonly shared: boolean;
    /** Whether the installer loaded the SELinux module, which it did when it wrote its file. */
    readonly selinuxModule: boolean;
  },
) => {
  const root = jailedRoot(host.stateRoot, user.uid);
  const threads = `${root}/threads`;
  const userFolders = input.keepData
    ? []
    : [
        ...input.threads.map((name) => `${threads}/${name}`),
        ...JAILED_STORES.map((store) => `${root}/${store}`),
      ];
  return {
    files: [
      `${host.polkitDirectory}/${polkitRulesFile(user.uid)}`,
      `${host.systemdDirectory}/${jailedUnitTemplate(user.uid)}`,
      // Without it the setup reads as not installed, kept data or not.
      `${root}/VERSION`,
      ...(input.shared ? [] : [`${host.busPolicyDirectory}/${BUS_POLICY_FILE}`]),
    ],
    userFolders,
    emptyFolders: input.keepData ? [] : [...userFolders, threads, root],
    /** Removed once `files` are, with the polkit rules among them. */
    selinuxModule: input.shared || !input.selinuxModule ? undefined : SELINUX_MODULE,
    /** Root's alone, with nothing of the user's in it. */
    rootTree: input.shared ? undefined : host.libexec,
  };
};

/** Removes the setup of the user sudo runs it for; refuses while any of their jailed VMs runs. */
export const uninstallJailer = Effect.fn("VmJailerSetup.uninstall")(function* (
  output: GuestImageOutput,
  options: { readonly keepData: boolean; readonly yes: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { host, user } = yield* requireSudo;
  const print = say(output);
  const root = jailedRoot(host.stateRoot, user.uid);
  const running = yield* spawner
    .string(
      systemCommand(tool.systemctl, [
        "list-units",
        "--plain",
        "--no-legend",
        "--state=active,activating,deactivating,reloading",
        `f10-vm-${user.uid}@*.service`,
      ]),
    )
    .pipe(Effect.mapError(setupError("Could not list the VM units.")));
  if (running.trim() !== "") {
    return yield* new VmJailerSetupError({
      detail: `Jailed VMs are running:\n${running.trimEnd()}\nStop them first (Stop VM, or stop F10 Code), then run this again.`,
    });
  }
  const threads = yield* fs
    .readDirectory(path.join(root, "threads"))
    .pipe(Effect.orElseSucceed(() => []));
  if (!options.keepData && threads.length > 0 && !options.yes) {
    return yield* new VmJailerSetupError({
      detail: `This deletes ${root}, with the disks of ${threads.length} jailed VM${threads.length === 1 ? "" : "s"}. Run it again with --yes to delete them, or with --keep-data to keep them.`,
    });
  }
  // The binaries and the bus policy are shared by every user's setup.
  const others = (yield* fs
    .readDirectory(host.systemdDirectory)
    .pipe(Effect.orElseSucceed(() => []))).filter(
    (name) => /^f10-vm-\d+@\.service$/u.test(name) && name !== jailedUnitTemplate(user.uid),
  );
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const plan = uninstallPlan(host, user, {
    keepData: options.keepData,
    threads,
    shared: others.length > 0,
    selinuxModule:
      (yield* exists(path.join(host.libexec, SELINUX_MODULE_FILE))) &&
      (yield* exists(tool.semodule)),
  });

  for (const file of plan.files) {
    yield* fs
      .remove(file, { force: true })
      .pipe(Effect.mapError(setupError(`Could not remove ${file}.`)));
  }
  if (plan.selinuxModule !== undefined) yield* run(tool.semodule, ["-r", plan.selinuxModule]);
  const present = yield* Effect.filter(plan.userFolders, (folder) =>
    fs.exists(folder).pipe(Effect.orElseSucceed(() => true)),
  );
  if (present.length > 0) {
    yield* run(tool.runuser, [
      "-u",
      user.name,
      "--",
      tool.find,
      ...present,
      "-xdev",
      "-mindepth",
      "1",
      "-delete",
    ]);
  }
  const empty = yield* Effect.filter(plan.emptyFolders, (folder) =>
    fs.exists(folder).pipe(Effect.orElseSucceed(() => true)),
  );
  if (empty.length > 0) yield* run(tool.rmdir, ["--", ...empty]);
  if (plan.rootTree !== undefined) {
    yield* fs
      .remove(plan.rootTree, { recursive: true, force: true })
      .pipe(Effect.mapError(setupError(`Could not remove ${plan.rootTree}.`)));
  }
  yield* run(tool.rmdir, ["--ignore-fail-on-non-empty", "--", host.stateRoot]).pipe(Effect.ignore);
  yield* reloadManagers;
  yield* print(`Removed the jailed VM setup of ${user.name} (uid ${user.uid}):`);
  const removed = [
    ...plan.files,
    ...(plan.selinuxModule === undefined ? [] : [`SELinux policy module ${plan.selinuxModule}`]),
    ...(options.keepData ? [] : [root]),
    ...(plan.rootTree === undefined ? [] : [plan.rootTree]),
  ];
  for (const file of removed) yield* print(`  ${file}`);
  if (options.keepData) {
    yield* print(
      `Kept ${root}. Its thread folders are yours, but sit in a folder only root can change: reinstall to use them, or run this again without --keep-data to delete them.`,
    );
  }
});
