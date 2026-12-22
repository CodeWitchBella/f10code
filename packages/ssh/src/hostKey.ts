import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** A key ssh accepted for a host, as ssh passes it to `KnownHostsCommand`. */
export interface SshHostKey {
  /** The host's name in `known_hosts`, such as `[example.com]:2222`. */
  readonly name: string;
  readonly type: string;
  readonly key: string;
}

/** What the user's own `known_hosts` says about a host's key. */
export type SshHostKeyTrust = "trusted" | "unlisted" | "different" | "revoked";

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
const knownHostsCommand = (script: string, name: string) => [
  ...ALWAYS_CHECK_ARGS,
  "-o",
  `KnownHostsCommand=/bin/sh -c '${script}' "${name}" %I %H %t %K`,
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

/** Makes ssh give up, before it signs in or sends anything, unless the host has one of `keys`. */
export const pinHostKeyArgs = (keys: ReadonlyArray<SshHostKey>): ReadonlyArray<string> =>
  knownHostsCommand(
    '[ "$1" != HOSTNAME ] || case " $0 " in *" $3:$4 "*) ;; *) exit 1 ;; esac',
    keys.map(({ type, key }) => `${type}:${key}`).join(" "),
  );

const runKeygen = Effect.fn("ssh/hostKey.runKeygen")(function* (
  args: ReadonlyArray<string>,
  stdin = "",
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("ssh-keygen", args, {
      stdin: { stream: Stream.make(new TextEncoder().encode(stdin)) },
      stderr: "ignore",
    }),
  );
  return yield* Stream.mkString(Stream.decodeText(child.stdout));
}, Effect.scoped);

/** `[bits] SHA256:… … (TYPE)`, as ssh prints it when it asks about a new host. */
const KEYGEN_FINGERPRINT = /(SHA256:\S+).*\(([^()\s]+)\)\s*$/u;
/** `# Host NAME found: line N [REVOKED|CA]`, followed by `NAME TYPE SHA256:…`. */
const KEYGEN_FOUND = /^# Host .* found: line \d+ ?(REVOKED|CA)?\s*$/u;
const KEYGEN_FOUND_KEY = /\s(SHA256:\S+)\s*$/u;

const readTrust = (found: string, fingerprint: string): SshHostKeyTrust => {
  let marker: string | undefined;
  let trust: SshHostKeyTrust = "unlisted";
  for (const line of found.split(/\r?\n/u)) {
    const header = KEYGEN_FOUND.exec(line);
    if (header !== null) {
      marker = header[1];
      continue;
    }
    const listed = KEYGEN_FOUND_KEY.exec(line)?.[1];
    if (listed === undefined) continue;
    if (marker === "REVOKED") {
      if (listed === fingerprint) return "revoked";
    } else if (marker === undefined && trust !== "trusted") {
      trust = listed === fingerprint ? "trusted" : "different";
    }
  }
  return trust;
};

/**
 * The key as a person compares it, and what `knownHosts` says about it. Null when ssh-keygen can't
 * read the key. A `knownHosts` that is missing or unreadable lists nothing.
 */
export const describeHostKey = Effect.fn("ssh/hostKey.describeHostKey")(function* (
  hostKey: SshHostKey,
  knownHosts?: string,
) {
  const printed = KEYGEN_FINGERPRINT.exec(
    yield* runKeygen(["-l", "-f", "-"], `${hostKey.type} ${hostKey.key}\n`),
  );
  if (printed === null) return null;
  const description: SshHostKeyDescription = { type: printed[2]!, fingerprint: printed[1]! };
  if (knownHosts === undefined) return description;
  const fs = yield* FileSystem.FileSystem;
  const found = (yield* fs.exists(knownHosts).pipe(Effect.orElseSucceed(() => false)))
    ? yield* runKeygen(["-F", hostKey.name, "-l", "-f", knownHosts])
    : "";
  return {
    ...description,
    trust: readTrust(found, description.fingerprint),
  } satisfies SshHostKeyDescription;
});
