/** The choice to start a VM thread with the project folder's uncommitted files and unpushed commits. */
import type { VcsVmLocalChangesResult, VmLocalChangesProblem } from "@t3tools/contracts/git";
import type { OrchestrationV2LaunchLocalChanges } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { shownPath } from "@t3tools/shared/hostPath";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

/** Without it a server would start the thread and leave the changes out. */
export const supportsVmLocalChanges = (config: ServerConfig | null | undefined): boolean =>
  config?.environment.capabilities.vmLocalChanges === true;

export interface VmLocalChangesChoice {
  readonly supported: boolean;
  /** What the project folder has now, null until the server has answered. */
  readonly state: VcsVmLocalChangesResult | null;
  readonly selected: boolean;
  /** The new thread's branch, or the one that its own branch starts from. */
  readonly branch: string | null;
  readonly workspaceMode: "local" | "worktree";
  readonly pullRequest: boolean;
}

function namedFiles(files: ReadonlyArray<string>, total: number, resolve: M): string {
  const names = files.map((file) => `"${shownPath(file)}"`).join(", ");
  const count = total - files.length;
  return count > 0 ? resolve(msg`${{ names }} and ${{ count }} more`) : names;
}

function folderProblem(problem: VmLocalChangesProblem, resolve: M): string {
  const files = namedFiles(problem.files, problem.fileCount, resolve);
  switch (problem.reason) {
    case "no-commit":
      return resolve(msg("The project folder has no commit yet. Commit something first."));
    case "detached":
      return resolve(
        msg(
          "The project folder has no branch checked out. Check out a branch, or finish the rebase.",
        ),
      );
    case "several-remotes":
      return resolve(
        msg(
          "The project has several Git remotes and none is called origin. Name one of them origin.",
        ),
      );
    case "conflicts":
      return resolve(msg`These files have merge conflicts. Resolve them first: ${{ files }}`);
    case "submodules":
      return resolve(
        msg`Changes in submodules and nested repositories can't go into a VM. Commit and push them there: ${{ files }}`,
      );
    case "lfs":
      return resolve(
        msg`Changed Git LFS files can't go into a VM. Commit and push them: ${{ files }}`,
      );
    case "linked-worktrees":
      return resolve(
        msg`Git worktrees inside the project folder can't go into a VM. Add them to .gitignore: ${{ files }}`,
      );
    case "unreadable":
      return problem.files.some((file) => file.endsWith("/"))
        ? // Ignoring only what is in it leaves Git a folder to look into.
          resolve(
            msg`These can't be read or aren't ordinary files. Fix, move or ignore them, and a folder by its own name: ${{ files }}`,
          )
        : resolve(
            msg`These can't be read or aren't ordinary files. Fix, move or ignore them: ${{ files }}`,
          );
    case "lfs-unpushed":
      return resolve(
        msg`The unpushed commits have Git LFS files, whose content can't go into a VM. Push the commits first: ${{ files }}`,
      );
    case "too-big":
      return resolve(
        msg`The uncommitted files are over 50 MiB. Commit, ignore or move the biggest: ${{ files }}`,
      );
  }
}

/** Why the choice can't be made, or can't be sent as it is. */
function choiceProblem(choice: VmLocalChangesChoice, resolve: M): string | null {
  const { state, selected } = choice;
  if (!choice.supported) {
    return resolve(
      msg("This server can't include the project folder's changes. Update it, or turn this off."),
    );
  }
  if (state === null) return resolve(msg("Looking at the project folder's changes…"));
  if (state.problem !== undefined) return folderProblem(state.problem, resolve);
  const { branch } = state;
  if (branch === null) return null;
  if (selected && branch !== choice.branch) {
    return resolve(
      msg`The project folder is on ${{ branch }} now. Choose that branch, or turn this off.`,
    );
  }
  return state.remoteAhead && choice.workspaceMode === "local"
    ? resolve(
        msg`The remote's ${{ branch }} has commits that the project folder doesn't. Pull first, or start a new branch.`,
      )
    : null;
}

/** How the choice is shown; null where there is nothing to choose. */
export function vmLocalChangesOption(
  choice: VmLocalChangesChoice,
  resolve: M,
): {
  readonly label: string;
  /** One sentence a line. */
  readonly detail: string | null;
  /** The branch that turning it on starts from; undefined while it can't be turned on. */
  readonly startsFrom: string | undefined;
} | null {
  const { state, selected } = choice;
  const branch = state?.branch ?? null;
  const commits = state?.unpushedCommits ?? 0;
  const files = state?.uncommittedFiles ?? 0;
  const hasChanges = choice.supported && branch !== null && commits + files > 0;
  if (!selected && (!hasChanges || choice.pullRequest)) return null;
  const problem = choiceProblem(choice, resolve);
  const newFiles = state?.newFiles ?? { count: 0, names: [] };
  const details = [
    // Also before it is chosen: a secret is usually in a file nobody has committed.
    ...(newFiles.count > 0
      ? [resolve(msg`New files: ${{ files: namedFiles(newFiles.names, newFiles.count, resolve) }}`)]
      : []),
    ...(selected && commits > 0
      ? [resolve(msg("The commits are pushed when the agent pushes its branch."))]
      : []),
  ];
  return {
    label: !hasChanges
      ? resolve(msg("Include uncommitted files and unpushed commits"))
      : files === 0
        ? resolve(
            msg`Include ${plural(
              { commits },
              {
                one: part`${{ commits }} unpushed commit`,
                other: part`${{ commits }} unpushed commits`,
              },
            )} from ${{ branch }}`,
          )
        : commits === 0
          ? resolve(
              msg`Include ${plural(
                { files },
                {
                  one: part`${{ files }} uncommitted file`,
                  other: part`${{ files }} uncommitted files`,
                },
              )} from ${{ branch }}`,
            )
          : resolve(
              msg`Include ${plural(
                { commits },
                {
                  one: part`${{ commits }} unpushed commit`,
                  other: part`${{ commits }} unpushed commits`,
                },
              )} and ${plural(
                { files },
                {
                  one: part`${{ files }} uncommitted file`,
                  other: part`${{ files }} uncommitted files`,
                },
              )} from ${{ branch }}`,
            ),
    detail: problem ?? (details.length > 0 ? details.join("\n") : null),
    startsFrom: problem === null && branch !== null ? branch : undefined,
  };
}

/** What a launch sends: what was shown, so that the server refuses it when the folder has moved on. */
export function vmLocalChangesLaunch(
  choice: VmLocalChangesChoice,
  resolve: M,
): { readonly refusal?: string; readonly localChanges?: OrchestrationV2LaunchLocalChanges } {
  if (!choice.selected) return {};
  const refusal = choiceProblem(choice, resolve);
  if (refusal !== null) return { refusal };
  const { head, branch, fingerprint } = choice.state ?? {};
  return head && branch && fingerprint
    ? { localChanges: { head, branch, fingerprint } }
    : { refusal: folderProblem({ reason: "no-commit", files: [], fileCount: 0 }, resolve) };
}
