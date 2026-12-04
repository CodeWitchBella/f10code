import { describe, expect, it } from "@effect/vitest";

import { guestCommandLine, sshArguments, sshEnvironment } from "./ssh.ts";

const target = {
  identityFile: "/t3/vm/threads/t1/keys/client_key",
  knownHostsFile: "/t3/vm/threads/t1/keys/known_hosts",
  vsockPath: "/run/user/1000/t3vm/abc/v.sock",
  nodePath: "/usr/bin/node",
};

const optionValues = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, index) => (args[index - 1] === "-o" ? [arg] : []));

describe("ssh into a VM", () => {
  it("ignores user ssh config and forwards nothing", () => {
    for (const tty of [false, true]) {
      const args = sshArguments(target, { tty });
      expect(args.slice(0, 2)).toEqual(["-F", "none"]);
      const options = optionValues(args);
      expect(options).toEqual(
        expect.arrayContaining([
          "BatchMode=yes",
          "IdentitiesOnly=yes",
          "IdentityAgent=none",
          `IdentityFile=${target.identityFile}`,
          "ForwardAgent=no",
          "ForwardX11=no",
          "ClearAllForwardings=yes",
          "PermitLocalCommand=no",
          "ControlMaster=no",
          "ControlPath=none",
        ]),
      );
      for (const flag of ["-A", "-X", "-Y", "-L", "-R", "-D", "-W", "-J", "-M", "-S"]) {
        expect(args).not.toContain(flag);
      }
      expect(args.at(-1)).toBe("agent@t3-vm");
      expect(args).toContain(tty ? "-tt" : "-T");
    }
  });

  it("pins the VM's host key and reaches sshd through the vsock handshake", () => {
    const options = optionValues(sshArguments(target, { tty: false }));
    expect(options).toEqual(
      expect.arrayContaining([
        "StrictHostKeyChecking=yes",
        `UserKnownHostsFile=${target.knownHostsFile}`,
        "GlobalKnownHostsFile=/dev/null",
        "HostKeyAlias=t3-vm",
        "UpdateHostKeys=no",
      ]),
    );
    const proxy = options.find((option) => option.startsWith("ProxyCommand="));
    expect(proxy).toMatch(
      /^ProxyCommand='\/usr\/bin\/node' -e '.*CONNECT .*' '\/run\/user\/1000\/t3vm\/abc\/v.sock' 22$/u,
    );
    // ssh expands %-tokens in ProxyCommand, so a literal percent must be doubled.
    const percent = optionValues(
      sshArguments({ ...target, vsockPath: "/tmp/t3vm%x/v.sock" }, { tty: false }),
    ).find((option) => option.startsWith("ProxyCommand="));
    expect(percent).toContain("'/tmp/t3vm%%x/v.sock'");
  });

  it("starts ssh with a minimal environment and no agent socket", () => {
    const env = sshEnvironment();
    expect(env).toEqual({ PATH: "/usr/bin:/bin", SHELL: "/bin/sh", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("runs the guest command with only the guest environment it is given", () => {
    expect(
      guestCommandLine({
        command: ["claude", "--print", "it's"],
        env: { ANTHROPIC_BASE_URL: "http://api.t3.internal" },
        cwd: "/workspace/sub dir",
        reportSession: true,
      }),
    ).toBe(
      "cd -- '/workspace/sub dir' && printf 't3-vm-session %s\\n' \"$$\" >&2 && exec env -i " +
        "'HOME=/home/agent' 'USER=agent' 'LOGNAME=agent' 'SHELL=/bin/bash' " +
        "'PATH=/usr/local/bin:/usr/bin:/bin' 'LANG=C.UTF-8' " +
        "'ANTHROPIC_BASE_URL=http://api.t3.internal' 'claude' '--print' 'it'\\''s'",
    );
    expect(() =>
      guestCommandLine({ command: ["true"], env: { "BAD NAME": "x" }, reportSession: false }),
    ).toThrow();
  });
});
