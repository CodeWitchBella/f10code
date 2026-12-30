// oxlint-disable effecttsgo/node-builtin-import -- the check is plain Node code on real files
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { addHostGitProject, inspectHostGit } from "./hostGit.ts";
import * as HostProcess from "./HostProcess.ts";

const files = {
  "project/.git/HEAD": "ref: refs/heads/main\n",
  "project/.git/objects/x": "",
  "project/clean.sh": "",
  "other/.git/HEAD": "",
  "other/tool": "",
  "home/bin/tool": "",
  "home/bin/python3.10": "",
  "home/bin/python3.12": "",
  "home/bin/node": "",
  "home/bin/sed": "",
  "home/bin/cat": "",
  "home/bin/git-lfs": "",
  "home/bin/mise": "",
  "shims/git-crypt": '#!/usr/bin/env bash\nexec "/opt/asdf" exec "git-crypt" "$@"\n',
};

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("inspectHostGit", () => {
  let root = "";
  beforeAll(async () => {
    root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-git-")),
    );
    for (const [name, text] of Object.entries(files)) {
      const file = NodePath.join(root, name);
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
      await NodeFSP.writeFile(file, text, { mode: 0o755 });
    }
    await NodeFSP.symlink("python3.12", `${root}/home/bin/python3`);
    await NodeFSP.symlink("node", `${root}/home/bin/renamed`);
    await NodeFSP.symlink("../home/bin/mise", `${root}/shims/git-lfs`);
    await NodeFSP.symlink("home/bin", `${root}/bin`);
    await NodeFSP.symlink("../project", `${root}/home/link`);
    addHostGitProject(`${root}/other`);
  });
  afterAll(() => NodeFSP.rm(root, { recursive: true, force: true }));

  const inspect = (env: Record<string, string> = {}) =>
    inspectHostGit({
      cwd: `${root}/project`,
      env: { HOME: `${root}/home`, PATH: `${root}/home/bin`, GIT_CONFIG_NOSYSTEM: "1", ...env },
      platform: "linux",
    });
  /** Also `blocked` for a command that Git gets a stub for. */
  const check = async (key: string, value: string, env?: Record<string, string>) => {
    const [, section, sub, name] = /^([^.]+)(?:\.(.*))?\.([^.]+)$/u.exec(key)!;
    const quoted = value.replaceAll("$ROOT", root).replace(/["\\]/gu, "\\$&");
    await NodeFSP.writeFile(
      `${root}/project/.git/config`,
      `[${section}${sub === undefined ? "" : ` "${sub}"`}]\n${name} = "${quoted}"\n`,
    );
    const { refusal, blocked } = await inspect(env);
    return (refusal ?? blocked[0]?.refusal)?.reason.replace("command-", "");
  };

  it.each([
    ["filter.x.clean", "git-lfs clean -- %f"],
    ["filter.x.clean", '"git-crypt" clean'],
    ["filter.x.clean", '"$ROOT/home/bin/python3" -m nbstripout -t'],
    ["filter.x.clean", "python3 -m nbstripout"],
    ["filter.x.clean", "$HOME/bin/tool --fast %f 2>/dev/null"],
    ["filter.x.clean", "sops --encrypt --input-type binary /dev/stdin"],
    ["filter.x.clean", "LC_ALL=C sed -e 's/[0-9]\\{3\\}$/x/;/^secret:/,+2d' | cat"],
    ["filter.x.clean", "sed --sandbox 'b;s/a/b/' -- %f"],
    ["merge.x.driver", "true"],
    ["merge.x.driver", "mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L"],
    ["diff.external", "difft"],
    ["diff.x.textconv", "sed -n p --"],
    ["gpg.ssh.program", "/Applications/1Password.app/Contents/MacOS/op-ssh-sign"],
    ["gpg.program", "gpg2"],
    ["filter.x.clean", "gpg --homedir ~/.keys --batch -e -r me"],
    ["core.sshCommand", "ssh -i .ssh/key -F /dev/null -o ProxyCommand='nc -X 5 %h %p'"],
    ["credential.helper", "cache --timeout=3600"],
    ["credential.helper", "/usr/lib/git-core/git-credential-libsecret"],
    ["credential.helper", "!$ROOT/home/bin/gh auth git-credential"],
    ["credential.helper", "!aws --profile x codecommit credential-helper $@"],
    [
      "credential.helper",
      '!f() { test "$1" = get && echo "username=${U}"; echo "password=$(cat ~/.t)"; }; f',
    ],
    // F10 Code starts none of these.
    ["alias.x", "!./x.sh"],
    ["core.editor", "./edit"],
  ])("lets Git start %s = %s", async (key, value) => {
    expect(await check(key, value)).toBeUndefined();
  });

  it.each([
    ["in-project", "filter.x.clean", "./clean.sh"],
    ["in-project", "filter.x.clean", "$ROOT/project/clean.sh %f"],
    // A VM thread of the other project can change it.
    ["in-project", "filter.x.clean", "$ROOT/other/tool"],
    ["in-project", "gpg.program", ".venv/bin/gpg"],
    ["in-project", "filter.x.clean", "$ROOT/project/cat"],
    ["in-project", "lfs.customtransfer.x.path", "./agent"],
    ["in-project", "remote.x.url", "ext::./agent %S"],
    ["unknown", "filter.x.clean", "mytool clean"],
    ["runs-code", "filter.x.clean", "node"],
    ["runs-code", "filter.x.clean", "$ROOT/home/bin/renamed clean"],
    ["runs-code", "filter.x.clean", "python3 -m black"],
    ["runs-code", "filter.x.clean", "timeout 5 ./clean.sh"],
    ["runs-code", "filter.x.clean", ". ./clean.sh"],
    ["runs-code", "filter.x.clean", "cat clean.sh | sh"],
    ["runs-code", "filter.x.clean", "sh -c 'exec \"$0\"' ./clean.sh"],
    ["python-module", "filter.x.clean", "python3.10 -m nbstripout"],
    ["unclear", "filter.x.clean", "PATH=.:$PATH tool"],
    ["unclear", "filter.x.clean", "`pwd`/clean.sh"],
    ["unclear", "filter.x.clean", "$(git rev-parse --show-toplevel)/clean.sh"],
    ["unclear", "filter.x.clean", "cat < clean.sh"],
    ["unclear", "filter.x.clean", "$ROOT/home/bin/tool --config ./tool.js"],
    // Git puts quotes around the path, which end the ones here.
    ["unclear", "filter.x.clean", "sed 's/a/%f/'"],
    ["unclear", "filter.x.clean", "sed s/a/b/e"],
    ["unclear", "filter.x.clean", "sed '1e ./clean.sh'"],
    ["unclear", "filter.x.clean", "sed 'w x'"],
    ["unclear", "filter.x.clean", "sed -f clean.sed"],
    ["unclear", "filter.x.clean", 'sed -- "$(cat .rules)"'],
    // A file can be called `--expression=e`.
    ["unclear", "filter.x.clean", "sed -n p %f"],
    ["unclear", "filter.x.clean", "gpg2 -d %f"],
    // The backslash takes the first of the quotes Git puts around the path.
    ["unclear", "filter.x.clean", "cat \\%f"],
    ["unclear", "filter.x.clean", "cat & ./clean.sh"],
    ["unclear", "filter.x.clean", "FOO=x cat"],
    ["in-project", "filter.x.clean", 'echo "$(./clean.sh)" "$(cat)"'],
    ["unclear", "filter.x.clean", "gpg --homedir .keys -e"],
    ["unclear", "filter.x.clean", "gpg --home=.keys -e"],
    ["unclear", "filter.x.clean", "gpg --agent-program /bin/sh -e"],
    ["unclear", "filter.x.clean", "sops exec-file x ./clean.sh"],
    ["unclear", "credential.helper", "!gh extension exec x"],
    ["unclear", "core.sshCommand", "ssh -o PKCS11Provider=./x"],
    ["unclear", "core.sshCommand", "ssh -o ProxyCommand='nc -e ./x %h'"],
    ["unclear", "gpg.ssh.defaultKeyCommand", "ssh-add -s ./x"],
    ["unclear", "filter.x.clean", "git -c alias.lfs=!./clean.sh lfs"],
    ["unclear", "core.sshCommand", "ssh -F ssh.conf"],
    ["unclear", "core.sshCommand", "ssh -To ProxyCommand=./clean.sh"],
    ["in-project", "credential.helper", "store; ./clean.sh"],
    ["runs-code", "credential.helper", "!f() { node x; }; f"],
    ["unclear", "lfs.customtransfer.x.args", "./agent.py"],
    ["in-project", "uploadpack.packObjectsHook", "./clean.sh"],
    // Git does the rest of its work without these.
    ["blocked", "merge.x.driver", "npx npm-merge-driver merge %A %O %B %P"],
    ["blocked", "merge.x.driver", "./clean.sh %A"],
    ["blocked", "diff.x.command", "./clean.sh"],
    ["blocked", "diff.external", "./clean.sh"],
    ["blocked", "diff.x.textconv", "gpg2 -d"],
  ])("refuses as %s: %s = %s", async (reason, key, value) => {
    expect(await check(key, value)).toBe(reason);
  });

  it("leaves folders of a project out of the paths Git gets, and looks programs up in the rest", async () => {
    // The last one is a link into the project.
    const dirty = (list: string) =>
      `:.:../bin:${root}/project/bin:${list}:bin:${root}/home/link/bin:`;
    const { environment } = await inspect({
      PATH: dirty(`${root}/bin`),
      PYTHONPATH: dirty(`${root}/home/lib`),
      LD_LIBRARY_PATH: ".",
      GIT_EXEC_PATH: "libexec",
    });
    expect(environment).toStrictEqual({
      PATH: `${root}/bin`,
      PYTHONPATH: `${root}/home/lib`,
      LD_LIBRARY_PATH: undefined,
      GIT_EXEC_PATH: undefined,
    });
    expect((await inspect({ PATH: `${root}/project` })).environment.PATH).toBe("/usr/bin:/bin");
    expect((await inspect()).environment).toEqual({});

    await NodeFSP.mkdir(`${root}/project/bin`);
    await NodeFSP.symlink("../../home/bin/renamed", `${root}/project/bin/git-lfs`);
    const first = { PATH: `${root}/project/bin:${root}/home/bin` };
    expect(await check("filter.x.clean", "git-lfs clean", first)).toBeUndefined();
  });

  it("refuses programs that mise and asdf choose by a project file", async () => {
    // Git's own programs come from the other folders, also past a single shim among the user's own.
    await NodeFSP.mkdir(`${root}/own`);
    await NodeFSP.symlink("../home/bin/mise", `${root}/own/git`);
    const both = { PATH: `${root}/shims:${root}/own:${root}/home/bin` };
    expect((await inspect(both)).environment.PATH).toBe(`${root}/home/bin`);
    expect(await check("filter.x.clean", "git-lfs clean", both)).toBeUndefined();
    const shims = { PATH: `${root}/shims:/nonexistent` };
    expect(await check("filter.x.clean", "git-lfs clean", shims)).toBe("shim");
    expect(await check("filter.x.clean", "git lfs clean", shims)).toBe("shim");
    expect(await check("filter.x.clean", "$ROOT/shims/git-crypt clean")).toBe("shim");
    expect(await check("filter.x.clean", "$ROOT/home/bin/git-lfs clean", shims)).toBeUndefined();
  });

  it("takes neither / nor the home folder for the work tree of a repository it is given", async () => {
    // How a new VM's project folder is prepared, here for a project inside another repository.
    const nested = `${root}/group/nested`;
    await NodeFSP.mkdir(`${root}/group/.git`, { recursive: true });
    await NodeFSP.writeFile(`${root}/group/.git/HEAD`, "");
    await NodeFSP.mkdir(`${nested}/.git`, { recursive: true });
    const from = async (cwd: string, clean: string) => {
      await NodeFSP.writeFile(`${nested}/.git/config`, `[filter "x"]\nclean = ${clean}\n`);
      const { environment, refusal } = await inspectHostGit({
        cwd,
        gitDir: `${nested}/.git`,
        env: { HOME: `${root}/home`, PATH: `${root}/home/bin`, GIT_CONFIG_GLOBAL: "/dev/null" },
        platform: "linux",
      });
      return refusal?.reason ?? environment;
    };
    for (const cwd of ["/", `${root}/home`]) {
      expect(await from(cwd, `${root}/home/bin/tool`)).toEqual({});
      expect(await from(cwd, `${nested}/clean.sh`)).toBe("command-in-project");
    }
  });

  it("checks the system's config and the commands in the environment too", async () => {
    await NodeFSP.rm(`${root}/project/.git/config`, { force: true });
    await NodeFSP.writeFile(`${root}/system`, '[filter "x"]\nclean = ./clean.sh\n');
    const found = async (env: Record<string, string>) => {
      const { refusal } = await inspect(env);
      return `${refusal?.reason} ${refusal?.setting}`;
    };
    const system = { GIT_CONFIG_SYSTEM: `${root}/system` };
    expect(await found({ ...system, GIT_CONFIG_NOSYSTEM: "0" })).toBe(
      "command-in-project filter.x.clean",
    );
    expect(await found(system)).toBe("undefined undefined");
    const entry = (key: string, value: string) =>
      found({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value });
    expect(await entry("Filter.x.Clean", "./clean.sh")).toBe("command-in-project filter.x.clean");
    expect(await entry("include.path", `${root}/system`)).toBe("command-in-project filter.x.clean");
    expect(await entry("filter.x.clean", "")).toBe("undefined undefined");
    for (const name of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS"]) {
      expect(await found({ [name]: "./clean.sh" })).toBe(`command-in-project ${name}`);
      expect(await found({ [name]: "" })).toBe("undefined undefined");
    }
    // What F10 Code itself sets with a key of its own.
    const ssh = `'ssh' '-F' '${root}/home/ssh/config' '-o' 'IdentityFile="${root}/home/ssh/id"'`;
    expect(await found({ GIT_SSH_COMMAND: ssh })).toBe("undefined undefined");
  });

  it("counts the repositories around it, its submodules and its other worktrees", async () => {
    const write = async (file: string, text: string) => {
      await NodeFSP.mkdir(NodePath.dirname(`${root}/${file}`), { recursive: true });
      await NodeFSP.writeFile(`${root}/${file}`, text);
    };
    const reasonIn = async (folder: string) =>
      (
        await inspectHostGit({
          cwd: `${root}/${folder}`,
          env: { HOME: `${root}/home`, GIT_CONFIG_NOSYSTEM: "1" },
          platform: "linux",
        })
      ).refusal?.reason;
    const filter = `[filter "x"]\nclean = ${root}/outer/tool.sh\n`;
    await write("outer/.git/HEAD", "");
    await write("outer/tool.sh", "");
    await write("outer/inner/.git/config", filter);
    expect(await reasonIn("outer/inner")).toBe("command-in-project");

    await write("outer/.git/modules/libs/a/HEAD", "");
    await write("outer/.git/modules/libs/a/modules/b/HEAD", "");
    await write("outer/.git/modules/libs/a/modules/b/config.worktree", filter);
    expect(await reasonIn("outer")).toBe("command-in-project");

    // Cloned in place, before it became a submodule.
    await write("super/.git/HEAD", "");
    await write("super/sub/.git/config", filter.replace("outer", "super"));
    expect(await reasonIn("super")).toBeUndefined();
    await write("super/.gitmodules", '[submodule "sub"]\npath = sub\n');
    expect(await reasonIn("super")).toBe("command-in-project");

    await write("main/.git/HEAD", "");
    await write("main/.git/config", `[filter "x"]\nclean = ${root}/linked/tool.sh\n`);
    expect(await reasonIn("main")).toBeUndefined();
    // What `git worktree add` and `move` leave there.
    await write("main/.git/worktrees/w/commondir", "../..\n");
    await write("linked/.git", `gitdir: ${root}/main/.git/worktrees/w\n`);
    expect(await reasonIn("main")).toBe("command-in-project");
  });
});
