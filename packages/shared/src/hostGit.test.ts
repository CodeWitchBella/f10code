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
  "bad/git-lfs": "",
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
    addHostGitProject(`${root}/other`);
  });
  afterAll(() => NodeFSP.rm(root, { recursive: true, force: true }));

  const inspect = (env: Record<string, string> = {}) =>
    inspectHostGit({
      cwd: `${root}/project`,
      env: { HOME: `${root}/home`, PATH: `${root}/home/bin`, ...env },
      platform: "linux",
    });
  const check = async (key: string, value: string, env?: Record<string, string>) => {
    const [, section, sub, name] = /^([^.]+)(?:\.(.*))?\.([^.]+)$/u.exec(key)!;
    const quoted = value.replaceAll("$ROOT", root).replace(/["\\]/gu, "\\$&");
    await NodeFSP.writeFile(
      `${root}/project/.git/config`,
      `[${section}${sub === undefined ? "" : ` "${sub}"`}]\n${name} = "${quoted}"\n`,
    );
    return (await inspect(env)).refusal?.reason.replace("command-", "");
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
    ["in-project", "lfs.customtransfer.x.path", "./agent"],
    ["in-project", "remote.x.url", "ext::./agent %S"],
    ["unknown", "filter.x.clean", "mytool clean"],
    ["runs-code", "filter.x.clean", "node"],
    ["runs-code", "filter.x.clean", "$ROOT/home/bin/renamed clean"],
    ["runs-code", "filter.x.clean", "python3 -m black"],
    ["runs-code", "merge.x.driver", "npx npm-merge-driver merge %A %O %B %P"],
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
    ["unclear", "filter.x.clean", "sed -f clean.sed"],
    // A file can be called `--expression=e`.
    ["unclear", "diff.x.textconv", "sed -n p"],
    ["unclear", "filter.x.clean", "git -c alias.lfs=!./clean.sh lfs"],
    ["unclear", "core.sshCommand", "ssh -F ssh.conf"],
    ["unclear", "core.sshCommand", "ssh -To ProxyCommand=./clean.sh"],
    ["in-project", "credential.helper", "store; ./clean.sh"],
    ["runs-code", "credential.helper", "!f() { node x; }; f"],
    ["unclear", "lfs.customtransfer.x.args", "./agent.py"],
  ])("refuses as %s: %s = %s", async (reason, key, value) => {
    expect(await check(key, value)).toBe(reason);
  });

  it("looks programs up on PATH as Git would, and again when a push adds one", async () => {
    const first = { PATH: `${root}/project/bin:${root}/home/bin` };
    expect(await check("filter.x.clean", "git-lfs clean", first)).toBeUndefined();
    await NodeFSP.mkdir(`${root}/project/bin`);
    await NodeFSP.copyFile(`${root}/bad/git-lfs`, `${root}/project/bin/git-lfs`);
    expect((await inspect(first)).refusal?.reason).toBe("command-in-project");
    const python = { PYTHONPATH: "lib" };
    expect(await check("filter.x.clean", "python3 -m nbstripout", python)).toBe("python-module");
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
          env: { HOME: `${root}/home` },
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
    await write("outer/.git/modules/libs/a/modules/b/config", filter);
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
