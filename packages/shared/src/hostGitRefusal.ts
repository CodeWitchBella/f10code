import type { HostGitRefusal } from "@t3tools/contracts";
import { type M, mFallback, msg } from "gt-i18n";

import { withProductName } from "./distribution.ts";

/** Says why Git doesn't start in a project, and what the user can do about it. */
export function hostGitRefusalText(refusal: HostGitRefusal, resolve: M = mFallback): string {
  const { file = "", setting = "", path = "", fix = "", version = "" } = refusal;
  switch (refusal.reason) {
    case "includes-project-file":
      return resolve(
        msg`${{ file }} includes ${{ path }}, a file in the project folder. Agents can change it, and Git config can start programs, so T3 Code doesn't use Git here. Move that file out of the project folder, or remove the include.`,
      );
    case "command-in-project":
      return resolve(
        msg`${{ file }} sets ${{ setting }} to a program in a project folder. Agents can change it, so T3 Code doesn't use Git here. Move the program out of your projects and set its full path, or remove the setting.`,
      );
    case "command-unknown":
      return resolve(
        msg`${{ file }} sets ${{ setting }} to a program that T3 Code doesn't know. It could run files that agents can change, so T3 Code doesn't use Git here. If the program doesn't run code from the project folder, set its full path. Otherwise remove the setting.`,
      );
    case "command-unclear":
      return resolve(
        msg`${{ file }} sets ${{ setting }} to a command that T3 Code can't fully check. It could run files that agents can change, so T3 Code doesn't use Git here. Put the command in a script outside your projects and set the script's full path, or remove the setting.`,
      );
    case "command-runs-code":
      return resolve(
        msg`${{ file }} sets ${{ setting }} to a program that can run code from the project folder. Agents can change that code, so T3 Code doesn't use Git here. Set a program outside your projects by its full path, or remove the setting.`,
      );
    case "command-python-module":
      return resolve(
        msg`${{ file }} sets ${{ setting }} to run nbstripout with a Python that looks for it in the project folder first. Agents can add files there, so T3 Code doesn't use Git here. Use Python 3.11 or newer, or run: ${{ fix }}`,
      );
    case "config-in-project":
      return resolve(
        msg`Your Git config file ${{ file }} is in this project's folder. Agents can change it, and Git config can start programs, so T3 Code doesn't use Git here. Keep that file outside the project folder.`,
      );
    case "config-unreadable":
      return resolve(
        msg`Git can't read its config file ${{ file }}. Fix the file, then try again.`,
      );
    case "config-check-failed":
      return resolve(msg`T3 Code couldn't read this project's Git config, so it didn't start Git.`);
    case "repository-in-project":
      return resolve(
        msg`${{ path }} is a Git repository made of this project's files. Agents can change its config, and Git config can start programs, so T3 Code doesn't use Git here.`,
      );
    case "git-too-old":
      return resolve(
        msg`T3 Code needs Git 2.31 or newer, and this computer has ${{ version }}. An older Git would run the project's hooks. Update Git, then try again.`,
      );
  }
}

/** For logs, agents and a VM's Git, which read English. */
export const hostGitRefusalEnglish = (refusal: HostGitRefusal): string =>
  withProductName(hostGitRefusalText(refusal));
