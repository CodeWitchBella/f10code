import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** A key ssh accepted for a host, as ssh passes it to `KnownHostsCommand`. */
export interface SshHostKey {
  /** The host's name in `known_hosts`, such as `[example.com]:2222`. */
  readonly name: string;
  readonly type: string;
  readonly key: string;
}

/**
 * What the user's own `known_hosts` says about a host's key. `authority`: a certificate authority
 * listed there signed it. `other-type`: only keys of other types are listed, so none of them can
 * be compared with it.
 */
export type SshHostKeyTrust =
  | "trusted"
  | "authority"
  | "unlisted"
  | "other-type"
  | "different"
  | "revoked";

export interface SshHostKeyDescription {
  readonly type: string;
  readonly fingerprint: string;
  /** Absent when there is no `known_hosts` to compare with. */
  readonly trust?: SshHostKeyTrust;
}

// ssh runs KnownHostsCommand on every connection only when these leave no way around the check: a
// shared connection has done its check already, and the other two skip it.
const ALWAYS_CHECK_ARGS = [
  "-o",
  "ControlMaster=no",
  "-o",
  "ControlPath=none",
  "-o",
  "VerifyHostKeyDNS=no",
  "-o",
  "NoHostAuthenticationForLocalhost=no",
];

// ssh splits the command into words before it fills in the tokens, so none of them can add a word.
const knownHostsCommand = (script: string, name: string, args: ReadonlyArray<string> = []) => [
  ...ALWAYS_CHECK_ARGS,
  "-o",
  `KnownHostsCommand=/bin/sh -c '${script}' "${name}" %I %H %t %K${args.map((arg) => ` "${arg}"`).join("")}`,
];

/**
 * Makes ssh name the host keys it checks on its stderr. ssh's own rules still decide whether to
 * trust them. The remote writes to the same stderr, so `marker` must be a random word.
 */
export const recordHostKeyArgs = (marker: string): ReadonlyArray<string> =>
  knownHostsCommand('echo "$0 $*" >&2', marker);

/** The host keys `recordHostKeyArgs` recorded; the last is the one ssh accepted. */
export const readRecordedHostKeys = (marker: string, stderr: string): ReadonlyArray<SshHostKey> =>
  stderr.split(/\r?\n/u).flatMap((line) => {
    const [found, reason, name, type, key, ...rest] = line.split(" ");
    return found === marker && reason === "HOSTNAME" && name && type && key && rest.length === 0
      ? [{ name, type, key }]
      : [];
  });

/**
 * Makes ssh give up, before it signs in or sends anything, unless the host has one of `keys`. It
 * then prints `marker`, a random word the remote can't know and so can't fake.
 */
export const pinHostKeyArgs = (
  keys: ReadonlyArray<SshHostKey>,
  marker: string,
): ReadonlyArray<string> =>
  knownHostsCommand(
    '[ "$1" != HOSTNAME ] || case " $5 " in *" $3:$4 "*) ;; *) echo "$0" >&2; exit 1 ;; esac',
    marker,
    [keys.map(({ type, key }) => `${type}:${key}`).join(" ")],
  );

const runKeygen = Effect.fn("ssh/hostKey.runKeygen")(function* (
  args: ReadonlyArray<string>,
  stdin: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    // `/dev/stdin` can't be opened when it is a socket, which is what Node passes.
    ChildProcess.make("/bin/sh", ["-c", 'cat | ssh-keygen "$@"', "sh", ...args], {
      stdin: { stream: Stream.make(new TextEncoder().encode(stdin)) },
      stderr: "ignore",
    }),
  );
  return yield* Stream.mkString(Stream.decodeText(child.stdout));
}, Effect.scoped);

/** The files' text; a missing or unreadable one lists nothing. */
export const readKnownHostsText = Effect.fn("ssh/hostKey.readKnownHostsText")(function* (
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const texts = yield* Effect.forEach(files, (file) =>
    fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
  );
  return texts.join("\n");
});

// Its own reader decides which lines are about the host: names may be hashed, wildcards or negated.
const findHost = (name: string, knownHosts: string, args: ReadonlyArray<string> = []) =>
  runKeygen(["-F", name, ...args, "-f", "/dev/stdin"], knownHosts);

/** `[bits] SHA256:… … (TYPE)`, as ssh prints it when it asks about a new host. */
const KEYGEN_FINGERPRINT = /(SHA256:\S+).*\(([^()\s]+)\)\s*$/u;
/** `# Host NAME found: line N [REVOKED|CA]`, followed by `NAME TYPE SHA256:… [comment]`. */
const KEYGEN_FOUND = /^# Host .* found: line \d+ ?(REVOKED|CA)?\s*$/u;
const KEYGEN_FOUND_KEY = /^\S+ (\S+) (SHA256:\S+)(?:\s|$)/u;

const TRUST_ORDER = ["unlisted", "other-type", "different", "trusted", "revoked"] as const;

const readTrust = (
  found: string,
  { type, fingerprint }: SshHostKeyDescription,
): (typeof TRUST_ORDER)[number] => {
  let marker: string | undefined;
  let trust = 0;
  for (const line of found.split(/\r?\n/u)) {
    const header = KEYGEN_FOUND.exec(line);
    if (header !== null) {
      marker = header[1];
      continue;
    }
    const [, listedType, listed] = KEYGEN_FOUND_KEY.exec(line) ?? [];
    if (listed === undefined || marker === "CA") continue;
    const same = listed === fingerprint;
    if (marker === "REVOKED") {
      if (same) return "revoked";
      continue;
    }
    const said = same ? "trusted" : listedType === type ? "different" : "other-type";
    trust = Math.max(trust, TRUST_ORDER.indexOf(said));
  }
  return TRUST_ORDER[trust]!;
};

/**
 * The key as a person compares it, and what `knownHosts` says about it. Null when ssh-keygen can't
 * read the key.
 */
export const describeHostKey = Effect.fn("ssh/hostKey.describeHostKey")(function* (
  hostKey: SshHostKey,
  knownHosts: string,
) {
  const printed = KEYGEN_FINGERPRINT.exec(
    yield* runKeygen(["-l", "-f", "-"], `${hostKey.type} ${hostKey.key}\n`),
  );
  if (printed === null) return null;
  // A certificate has the fingerprint of the key it is for, which is what people compare.
  const description = { type: printed[2]!.replace(/-CERT$/u, ""), fingerprint: printed[1]! };
  const found = yield* findHost(hostKey.name, knownHosts, ["-l"]);
  return {
    ...description,
    trust: readTrust(found, description),
  } satisfies SshHostKeyDescription;
});

const MARKED_LINE = /^(@cert-authority|@revoked) \S+ ([\w@.-]+) ([\w+/=]+)/u;

/**
 * Makes ssh connect only if a certificate authority `knownHosts` lists for the host signed its
 * key, and record the key as `recordHostKeyArgs` does. Null when there is no such authority or
 * certificate. That the host offers a certificate proves nothing: ssh falls back to the plain key.
 */
export const requireAuthorityArgs = Effect.fn("ssh/hostKey.requireAuthorityArgs")(function* (
  { name, type }: SshHostKey,
  knownHosts: string,
  marker: string,
) {
  if (!type.includes("-cert") || !/^[\w.:[\]-]+$/u.test(name)) return null;
  const lines = (yield* findHost(name, knownHosts)).split(/\r?\n/u).flatMap((line) => {
    const [, mark, keyType, key] = MARKED_LINE.exec(line) ?? [];
    return mark === undefined ? [] : [`${mark} ${name} ${keyType} ${key}`];
  });
  if (!lines.some((line) => line.startsWith("@cert-authority"))) return null;
  return [
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    ...knownHostsCommand(
      'echo "$0 $1 $2 $3 $4" >&2; shift 4; for line; do echo "$line"; done',
      marker,
      lines,
    ),
  ];
});
