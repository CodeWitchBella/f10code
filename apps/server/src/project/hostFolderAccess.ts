import type { HostFolderOverride } from "@t3tools/contracts/hostFolderOverride";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  composeHostFolderOverride,
  flatpakFolderGrants,
  flatpakOverrideAppId,
  isInsideFolder,
} from "@t3tools/shared/flatpakOverride";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { SandboxMode } from "../sandboxMode.ts";

// Where the document portal mounts files and folders it hands a Flatpak app.
const PORTAL_DOCUMENT_PATH = /^\/run\/(?:user\/\d+|flatpak)\/doc(?:\/|$)/u;

export const hostFolderOverrideMessage = (override: HostFolderOverride) =>
  override.kind === "command"
    ? `This app runs in a sandbox and can't see ${override.path} yet. Run this on the host, then restart the app: ${override.grantCommand}`
    : `This app runs in a sandbox and can't see ${override.path || "that folder"}. ${override.reason}`;

/**
 * Which folders a sandboxed server can keep a project in. Its own `/`, `/tmp` and home are tmpfs
 * that vanish on restart, so a folder counts only when it comes from the host: the app's projects
 * folder or a folder `/.flatpak-info` lists as granted. Without that file (a dev server in sandbox
 * mode) any folder that exists counts; in a Flatpak that can't read it, only the projects folder.
 */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const sandboxMode = yield* SandboxMode;
  const appId = flatpakOverrideAppId(yield* HostProcess.FlatpakInfo);
  const projectsRoot = ServerConfig.newProjectsFolder(baseDir, path);

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));

  // Flatpak grants a symlink's target, so no folder on the way may be one. A link that dangles in
  // the sandbox (say ~/code/x -> ~/.config) still counts; Silverblue's /home -> var/home is fine.
  const firstSymlink = Effect.fn("HostFolderAccess.firstSymlink")(function* (target: string) {
    let current = "/";
    for (const segment of target.split("/").filter(Boolean)) {
      current = path.join(current, segment);
      const info = yield* fileSystem.lstat(current).pipe(Effect.option);
      if (Option.isNone(info)) return undefined;
      if (info.value.type !== "SymbolicLink") continue;
      const link = yield* fileSystem.readLink(current).pipe(Effect.option);
      if (current === "/home" && Option.exists(link, (to) => path.resolve("/", to) === "/var/home"))
        continue;
      return current;
    }
    return undefined;
  });

  const grantable = Effect.fn("HostFolderAccess.grantable")(function* (
    folder: string,
    home: string,
  ) {
    const override = composeHostFolderOverride(folder, home, appId);
    if (override.kind !== "command") return override;
    const link = yield* firstSymlink(override.path);
    if (link === undefined) return override;
    return {
      kind: "refused" as const,
      path: override.path,
      reason: `${link} is a symbolic link, and Flatpak would grant the folder it points to. Enter the real folder's path.`,
    };
  });

  const hostKept = Effect.fn("HostFolderAccess.hostKept")(function* (folder: string, home: string) {
    if (!(yield* exists(folder))) return false;
    const info = yield* HostProcess.FlatpakInfo;
    if (info !== null) {
      const grants = flatpakFolderGrants(info, home);
      if (grants !== "all" && !grants.some((grant) => isInsideFolder(folder, grant))) return false;
    }
    return (yield* grantable(folder, home)).kind === "command";
  });

  const refused = (folder: string, reason: string): HostFolderOverride => ({
    kind: "refused",
    path: folder,
    reason,
  });

  /**
   * What the user must grant before `workspaceRoot` holds a project; undefined when nothing. A
   * folder still to be made must go inside a host-kept one: folders made above it live only in
   * the sandbox.
   */
  const missingAccess = Effect.fn("HostFolderAccess.missingAccess")(function* (
    workspaceRoot: string,
    createIfMissing: boolean,
  ): Effect.fn.Return<HostFolderOverride | undefined> {
    if (!sandboxMode) return undefined;
    const home = yield* HostProcess.HomeDirectory;
    const resolved = path.resolve(expandHomePath(workspaceRoot.trim(), home));
    if (isInsideFolder(resolved, projectsRoot)) return undefined;
    if (isInsideFolder(resolved, baseDir)) {
      return refused(
        resolved,
        "This is the app's own data folder, which holds its keys and VMs. Choose a project folder.",
      );
    }
    // A portal path exists in the sandbox, but stands in for the folder only until a restart.
    if (PORTAL_DOCUMENT_PATH.test(resolved)) {
      return refused(
        resolved,
        "This folder came through the desktop's file portal, which lends it to the app only until it restarts. Enter the folder's own path instead.",
      );
    }
    if ((yield* HostProcess.InFlatpak) && (yield* HostProcess.FlatpakInfo) === null) {
      return refused(
        resolved,
        "The app can't read /.flatpak-info, so it can't tell which folders it was granted. Choose a folder in its projects folder.",
      );
    }
    if (yield* hostKept(resolved, home)) return undefined;
    const target = yield* grantable(resolved, home);
    if (target.kind === "refused" || !createIfMissing || (yield* exists(resolved))) return target;
    let missing = resolved;
    let existing = path.dirname(resolved);
    while (existing !== missing && !(yield* exists(existing))) {
      missing = existing;
      existing = path.dirname(existing);
    }
    if (yield* hostKept(existing, home)) return undefined;
    return yield* grantable(missing === resolved ? existing : missing, home);
  });

  const revokeCommand = Effect.fn("HostFolderAccess.revokeCommand")(function* (
    workspaceRoot: string,
  ) {
    if (!sandboxMode || isInsideFolder(workspaceRoot, baseDir)) return undefined;
    const override = yield* grantable(workspaceRoot, yield* HostProcess.HomeDirectory);
    return override.kind === "command" ? override.revokeCommand : undefined;
  });

  return { missingAccess, revokeCommand };
});
