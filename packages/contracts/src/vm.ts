import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import {
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

const VmVcpuCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }));
const VmMemoryMib = Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 1_048_576 }));
const VmDiskGib = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 }));
const VmIdleTimeoutMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }));

/** `type base64` only: no options or comment, since it becomes a line of the guest's authorized keys. */
const VM_EDITOR_SSH_PUBLIC_KEY_PATTERN =
  /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}$/u;

/** A key the user said is theirs, so Zed may sign in to VM threads with it. */
export const VmEditorSshKey = Schema.Struct({
  publicKey: Schema.String.check(Schema.isPattern(VM_EDITOR_SSH_PUBLIC_KEY_PATTERN)),
  /** `SHA256:…`, as `ssh-keygen -l` prints it, to tell keys apart in Settings. */
  fingerprint: Schema.String,
});
export type VmEditorSshKey = typeof VmEditorSshKey.Type;

/** Firecracker VMs for VM-isolated threads. The image is always the server's own, in `<T3 home>/vm/images`. */
export const VmSettings = Schema.Struct({
  vcpuCount: VmVcpuCount.pipe(Schema.withDecodingDefault(Effect.succeed(4))),
  memoryMib: VmMemoryMib.pipe(Schema.withDecodingDefault(Effect.succeed(4096))),
  /** Applies when a thread's data disk is created; existing disks keep their size. */
  diskGib: VmDiskGib.pipe(Schema.withDecodingDefault(Effect.succeed(20))),
  /** A VM with no agent, terminal or command running stops after this long. */
  idleTimeoutMinutes: VmIdleTimeoutMinutes.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  /**
   * VMs never start below the `isolated` level. Unset until the server first sees VMs can run
   * isolated, which turns it on; turning it off needs a confirmation.
   */
  vmRequireIsolation: Schema.optionalKey(Schema.Boolean),
  /**
   * VM threads' Claude sees the user's `CLAUDE.md`, skills and enabled plugins from its instance's
   * config folder, read-only. Never `settings.json`, which holds hooks, permissions and env values.
   */
  syncUserConfig: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Keys the guest's `sshd` accepts when the user's Zed opens a VM thread over SSH, each confirmed
   * by the user after Zed offered it. Removing one ends its open connections.
   */
  editorSshKeys: Schema.Array(VmEditorSshKey).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type VmSettings = typeof VmSettings.Type;

export const VmSettingsPatch = Schema.Struct({
  vcpuCount: Schema.optionalKey(VmVcpuCount),
  memoryMib: Schema.optionalKey(VmMemoryMib),
  diskGib: Schema.optionalKey(VmDiskGib),
  idleTimeoutMinutes: Schema.optionalKey(VmIdleTimeoutMinutes),
  vmRequireIsolation: Schema.optionalKey(Schema.Boolean),
  syncUserConfig: Schema.optionalKey(Schema.Boolean),
  editorSshKeys: Schema.optionalKey(Schema.Array(VmEditorSshKey)),
});

export const VM_HOST_NAME_MAX_LENGTH = 253;
export const VM_NETWORK_ALLOWLIST_MAX_ENTRIES = 200;

/** How the proxy and clients compare host names and allowlist entries. */
export function normalizeVmHostName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/u, "");
}

/**
 * Whether an allowlist lets `hostname`, as `normalizeVmHostName` returns it, through: exact names, or
 * `*.example.com` for any name below example.com (not example.com itself).
 */
export const isVmHostAllowlisted = (allowlist: ReadonlyArray<string>, hostname: string) =>
  allowlist.some((entry) => vmHostMatches(entry, hostname));

export function vmHostMatches(entry: string, hostname: string): boolean {
  const pattern = normalizeVmHostName(entry);
  return pattern.startsWith("*.")
    ? hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1
    : hostname === pattern;
}

/** T3 Code's own guest routes, which no allowlist entry may name. */
export function isVmInternalHostName(name: string): boolean {
  return name === "t3.internal" || name.endsWith(".t3.internal");
}

// A host name, or `*.` and one for the names below it. No IP literals, ports or single labels.
const VM_NETWORK_HOST_PATTERN =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
const VmNetworkHost = Schema.String.check(
  Schema.isMaxLength(VM_HOST_NAME_MAX_LENGTH),
  Schema.isPattern(VM_NETWORK_HOST_PATTERN),
);

/** The registry whose tools send its audit requests, the one extra a kind allows so far. */
export const VM_NPM_REGISTRY = "npm";

/** How a host is download only. */
export const VmDownloadAccess = Schema.Struct({
  /** The kind of registry the host is. One this version doesn't know gets plain downloads. */
  registry: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /** An npm registry's audit requests, which send the list of packages, are refused too. */
  audit: Schema.optionalKey(Schema.Literal(false)),
});
export type VmDownloadAccess = typeof VmDownloadAccess.Type;

const VmNetworkDownloadHost = Schema.Struct({
  host: VmNetworkHost,
  ...VmDownloadAccess.fields,
});
export type VmNetworkDownloadHost = typeof VmNetworkDownloadHost.Type;

/** A host for all requests is its name alone, any other says how it is download only. */
const VmNetworkAllowlistEntry = Schema.Union([VmNetworkHost, VmNetworkDownloadHost]);
export type VmNetworkAllowlistEntry = typeof VmNetworkAllowlistEntry.Type;

/** An entry's name as requests are matched to it, and how it is download only, if it is. */
export function vmAllowlistRow(entry: VmNetworkAllowlistEntry): {
  readonly entry: string;
  readonly download?: VmDownloadAccess;
} {
  if (typeof entry === "string") return { entry: normalizeVmHostName(entry) };
  const { host, ...download } = entry;
  return { entry: normalizeVmHostName(host), download };
}

/** Hosts a VM thread's guest may reach with `CONNECT host:443`; everything else is blocked. */
export const VmNetworkAllowlist = Schema.Array(VmNetworkAllowlistEntry).check(
  Schema.isMaxLength(VM_NETWORK_ALLOWLIST_MAX_ENTRIES),
  Schema.makeFilter((entries: ReadonlyArray<VmNetworkAllowlistEntry>) => {
    const rows = entries.map(vmAllowlistRow);
    return (
      rows.every(
        ({ entry, download }) =>
          download === undefined || rows.filter((row) => row.entry === entry).length === 1,
      ) || "A host is on the list twice."
    );
  }),
);

/** The hosts a VM may reach, resolved. Which list decides for a host takes both: ask `vmHostReach`. */
export interface VmReachableHosts {
  /** For all requests, except names that a more specific entry of `downloadHosts` matches. */
  readonly allowlist: ReadonlyArray<string>;
  /** Download only, except names that a more specific entry of `allowlist` matches. */
  readonly downloadHosts: ReadonlyArray<VmNetworkDownloadHost>;
}

/**
 * What a VM may do at `hostname`, as `normalizeVmHostName` returns it. The most specific entry of
 * both lists decides: its own name, else the longest wildcard.
 */
export function vmHostReach(
  { allowlist, downloadHosts }: VmReachableHosts,
  hostname: string,
): "blocked" | "all" | VmDownloadAccess {
  let best = 0;
  let reach: "blocked" | "all" | VmDownloadAccess = "blocked";
  const consider = (entry: string, next: "all" | VmDownloadAccess) => {
    // Of the entries that match one name, each ends in the next: `*.b.c` is `.b.c`, below `a.b.c`.
    const { length } = normalizeVmHostName(entry).replace(/^\*/u, "");
    if (length <= best || !vmHostMatches(entry, hostname)) return;
    best = length;
    reach = next;
  };
  for (const download of downloadHosts) consider(download.host, download);
  for (const entry of allowlist) consider(entry, "all");
  return reach;
}

/** Whether a download-only host takes the audit requests of npm and the tools like it. */
export const allowsNpmAudit = ({ registry, audit }: VmDownloadAccess): boolean =>
  registry === VM_NPM_REGISTRY && audit !== false;

/** A host that a VM's page was refused, since pages can't be held to downloads. */
export const VmPageBlockedHost = Schema.Struct({
  hostname: Schema.String,
  /** The entries that must take all requests for pages to load it: the host, as an entry of its own. */
  allow: Schema.Array(Schema.String),
});
export type VmPageBlockedHost = typeof VmPageBlockedHost.Type;

export const VM_MAX_RUNNING_TASKS = 32;
export const VM_MAX_TASK_STARTS_PER_HOUR = 1_000;
export const VM_MAX_TASK_DEPTH = 5;
export const VM_MAX_TASK_VMS = 16;

const limit = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));

// "Together" below: the agents of one VM, and those of every VM that was made for their tasks.

/** Tasks in their parent's VM that agents together may have running; null goes by a VM's memory. */
export const VmRunningTasks = Schema.NullOr(limit(VM_MAX_RUNNING_TASKS));
/** Tasks and follow-ups that agents together may start in an hour. */
export const VmTaskStartsPerHour = limit(VM_MAX_TASK_STARTS_PER_HOUR);
/** How many delegations deep a VM's tasks may go: with 1, a task can't delegate. */
export const VmTaskDepth = limit(VM_MAX_TASK_DEPTH);
/** Tasks with a VM of their own that agents together may have running; with 0, none get one. */
export const VmTaskVms = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: VM_MAX_TASK_VMS }),
);

export const VM_SETUP_SCRIPT_MAX_LENGTH = 65_536;
export const VM_SETUP_MAX_PATTERNS = 100;
export const VM_SETUP_PATTERN_MAX_LENGTH = 256;

/**
 * Files a project's setup gets a copy of, as a Git glob pathspec from the repository's root: `*`
 * stays in one folder, `**` crosses folders, and a folder's name takes all of it. Git would match
 * nothing for the paths refused here, or everything for `.`.
 */
export const VmSetupPattern = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(VM_SETUP_PATTERN_MAX_LENGTH),
  Schema.isPattern(/^(?!\/)(?!.*\/\/)(?!(?:.*\/)?\.{1,2}(?:\/|$))[^\0-\x1f\x7f]+$/u, {
    message: 'Expected a path from the repository\'s root, without "." or ".." as a folder',
  }),
);

/**
 * A project settings' part of its VM setup, after the `vmSetup` of the repository's `.f10code.yaml`:
 * `run` runs as root over the VM image when the setup image is made, in a folder with only the files
 * `copy` names. An empty `run` is no setup. Never in t3.json: the guest can edit and push
 * repository files.
 */
export const VmSetup = Schema.Struct({
  copy: Schema.Array(VmSetupPattern)
    .check(Schema.isMaxLength(VM_SETUP_MAX_PATTERNS))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  run: TrimmedString.check(Schema.isMaxLength(VM_SETUP_SCRIPT_MAX_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
});
export type VmSetup = typeof VmSetup.Type;

/** Why an existing VM disk booted without its project's setup. */
export const VmSetupMissing = Schema.Struct({
  reason: Schema.Literals([
    "repository-unavailable",
    "branch-missing",
    "file-invalid",
    "script-failed",
    "timed-out",
    "other",
  ]),
  /** With `script-failed`. */
  exitCode: Schema.optional(Schema.Number),
  /**
   * The bounded end of the setup's output, or with `file-invalid` what is wrong in the branch's
   * `.f10code.yaml`: a guest or a branch wrote it, so show it as plain text only.
   */
  output: Schema.optional(Schema.String),
});
export type VmSetupMissing = typeof VmSetupMissing.Type;

/**
 * A VM booted fresh though nobody had stopped it, and what ran in it ended. `update`: the app now
 * boots VMs over other files or settings than the saved one had.
 */
export const VmFreshStart = Schema.Struct({ cause: Schema.Literals(["update", "other"]) });
export type VmFreshStart = typeof VmFreshStart.Type;

/** A deleted thread's Git worktree that stayed in the VM, since something in it would be lost. */
export const VmWorktreeKept = Schema.Struct({
  /** Of the deleted thread. */
  title: Schema.String,
  path: Schema.String,
  branch: Schema.NullOr(Schema.String),
  reason: Schema.Literals(["changes", "commits", "in-progress", "worktree", "other"]),
});
export type VmWorktreeKept = typeof VmWorktreeKept.Type;

const VM_NETWORK_CREDENTIALS_MAX_ENTRIES = 100;

/**
 * How the proxy sends a credential: `basic` is a user name and password (a PyPI token is the
 * password for the user name `__token__`), `bearer` a token, `header` a header of its own name.
 */
export const VmNetworkCredentialScheme = Schema.Literals(["basic", "bearer", "header"]);
export type VmNetworkCredentialScheme = typeof VmNetworkCredentialScheme.Type;

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
// The proxy sets or drops these itself.
const RESERVED_HEADER_NAMES = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export type VmNetworkCredentialProblem =
  | "control-character"
  | "colon-in-user"
  | "unexpected-name"
  | "invalid-header-name"
  | "reserved-header-name";

/** Why a credential can't be sent, or null when it can. */
export function vmNetworkCredentialProblem(credential: {
  readonly scheme: VmNetworkCredentialScheme;
  readonly name?: string | undefined;
  readonly value: string;
}): VmNetworkCredentialProblem | null {
  const name = credential.name ?? "";
  if (/[\0-\x1f\x7f]/u.test(credential.value) || /[\0-\x1f\x7f]/u.test(name)) {
    return "control-character";
  }
  if (credential.scheme === "basic" && name.includes(":")) return "colon-in-user";
  if (credential.scheme === "bearer" && name !== "") return "unexpected-name";
  if (credential.scheme === "header") {
    if (!HTTP_TOKEN.test(name)) return "invalid-header-name";
    if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) return "reserved-header-name";
  }
  return null;
}

/**
 * A credential T3 Code's proxy adds to a host's requests from VM threads. The guest never holds
 * it: the proxy intercepts the host's HTTPS with a CA the guest trusts and adds the header.
 */
export const VmNetworkCredential = Schema.Struct({
  scheme: VmNetworkCredentialScheme,
  /** `basic`: the user name. `header`: the header's name. */
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  /**
   * The password, token or header value. It lives in the secret store; clients see it empty with
   * `valueRedacted`, and sending that back keeps it.
   */
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((credential) => {
    const problem = vmNetworkCredentialProblem(credential);
    return problem === null || `This credential can't be sent (${problem}).`;
  }),
);
export type VmNetworkCredential = typeof VmNetworkCredential.Type;

/**
 * By allowlist entry: the host, or `*.example.com` for the names below it. Keys are checked here,
 * not by the record's key schema, which would drop a bad one silently.
 */
export const VmNetworkCredentials = Schema.Record(Schema.String, VmNetworkCredential).check(
  Schema.makeFilter((credentials) => {
    const hosts = Object.keys(credentials);
    if (hosts.length > VM_NETWORK_CREDENTIALS_MAX_ENTRIES) {
      return `At most ${VM_NETWORK_CREDENTIALS_MAX_ENTRIES} credentials.`;
    }
    const invalid = hosts.find(
      (host) => host.length > VM_HOST_NAME_MAX_LENGTH || !VM_NETWORK_HOST_PATTERN.test(host),
    );
    return invalid === undefined || `${invalid} is not a host name or *.domain.`;
  }),
);
export type VmNetworkCredentials = typeof VmNetworkCredentials.Type;

// They stand in the app's own sentences, so nothing in them can read as a part of one.
const REQUESTED_NAME = /^[\x21-\x7e]{1,128}$/u;
const REQUESTED_REASON_MAX_LENGTH = 300;

/**
 * What code in a VM asked the user for: a credential for one exact host, sent as `scheme` says.
 * Everything here is the guest's choice, checked by `vmRequestedCredentialHost` and
 * `vmRequestReason`.
 */
export const VmRequestedCredential = Schema.Struct({
  host: Schema.String,
  scheme: VmNetworkCredentialScheme,
  /** `basic`: the user name, absent when the user enters it. `header`: the header's name. */
  name: Schema.optional(Schema.String),
  /** The guest's words. Show them as its words, and as plain text only. */
  reason: Schema.String,
});
export type VmRequestedCredential = typeof VmRequestedCredential.Type;

/** The one host a VM may ask a credential for, as it is compared and shown; null for anything else. */
export function vmRequestedCredentialHost(host: string): string | null {
  const name = normalizeVmHostName(host);
  return name.length <= VM_HOST_NAME_MAX_LENGTH &&
    !name.startsWith("*") &&
    !isVmInternalHostName(name) &&
    VM_NETWORK_HOST_PATTERN.test(name)
    ? name
    : null;
}

/**
 * The headers a VM may name for a credential: those whose purpose is one. A host may send others
 * back (`Origin`, `X-Request-Id`, `Idempotency-Key`), which would show the guest the value.
 */
const REQUESTED_HEADER_NAMES = new Set([
  "authorization",
  "cf-access-client-secret",
  "circle-token",
  "dd-application-key",
  "deploy-token",
  "x-auth-key",
  "x-consul-token",
  "x-figma-token",
  "x-functions-key",
  "x-jfrog-art-api",
  "x-plex-token",
  "x-postmark-account-token",
  "x-postmark-server-token",
  "x-rapidapi-key",
  "x-vault-token",
]);
const REQUESTED_HEADER_NAME_ENDING =
  /(?:^|-)(?:api-?key|api-token|access-?key|access-token|auth-token|private-token|subscription-key)$/u;
const OTHER_PURPOSE_HEADER_NAME = /^(?:access-control|sec|proxy)-|idempoten|csrf|xsrf|cache/u;

/** Whether a VM may ask for a credential in the header `name`. */
export function isVmRequestedHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    REQUESTED_HEADER_NAMES.has(lower) ||
    (REQUESTED_HEADER_NAME_ENDING.test(lower) && !OTHER_PURPOSE_HEADER_NAME.test(lower))
  );
}

/** Whether a VM may ask for a credential under this user or header name. */
export function isVmRequestedCredentialName(
  scheme: VmNetworkCredentialScheme,
  name: string | undefined,
): boolean {
  return (
    (name === undefined || REQUESTED_NAME.test(name)) &&
    vmNetworkCredentialProblem({
      scheme,
      ...(name === undefined ? {} : { name }),
      value: "",
    }) === null
  );
}

/** One short line without invisible, reordering or piled up characters. */
export function vmRequestReason(reason: string): string {
  const line = reason
    .replace(/\s+/gu, " ")
    .replace(/\p{C}/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .trim();
  const characters = Array.from(line);
  return characters.length <= REQUESTED_REASON_MAX_LENGTH
    ? line
    : `${characters.slice(0, REQUESTED_REASON_MAX_LENGTH - 1).join("")}…`;
}

/** What a user may set one of a VM's task limits to. `Infinity` isn't JSON, so no limit has a name. */
export const VmTaskLimit = Schema.Union([PositiveInt, Schema.Literal("unlimited")]);
export type VmTaskLimit = typeof VmTaskLimit.Type;

/** The task limits an agent in a VM may ask to raise, and the user may. */
export const VmRaisableTaskLimit = Schema.Literals(["running", "startsPerHour"]);
export type VmRaisableTaskLimit = typeof VmRaisableTaskLimit.Type;

/**
 * What the user allowed the agents of a VM, and of the VMs made for its tasks, over the settings.
 * It never lowers a limit.
 */
export const VmTaskRaise = Schema.Struct({
  running: Schema.optionalKey(VmTaskLimit),
  startsPerHour: Schema.optionalKey(VmTaskLimit),
});
export type VmTaskRaise = typeof VmTaskRaise.Type;

const VmTaskLimitWish = Schema.Struct({
  /** What held when the card opened. */
  current: Schema.Int,
  /** The guest's choice. */
  requested: PositiveInt,
});

/** The higher task limits that code in a VM asked the user for. */
export const VmTaskLimitWishes = Schema.Struct({
  running: Schema.optionalKey(VmTaskLimitWish),
  startsPerHour: Schema.optionalKey(VmTaskLimitWish),
});
export type VmTaskLimitWishes = typeof VmTaskLimitWishes.Type;

/** The two inputs of a card for a user name and password when the guest named no user. */
export const VM_CREDENTIAL_USER_FIELD = "user";
export const VM_CREDENTIAL_PASSWORD_FIELD = "password";

/**
 * What a VM thread may do on its project's forge with the user's account: nothing, read, or also
 * open pull requests.
 */
export const VmForgeAccess = Schema.Literals(["off", "read", "open-pull-requests"]);
export type VmForgeAccess = typeof VmForgeAccess.Type;

export const VM_ACCESS_MAX_ENTRIES = 200;

/** Projects whose VM threads a VM thread may read; its own is one only when listed. */
export const VmReadableProjects = Schema.Array(ProjectId).check(
  Schema.isMaxLength(VM_ACCESS_MAX_ENTRIES),
);

const boundedEntries = <Value>() =>
  Schema.makeFilter(
    (entries: Readonly<Record<string, Value>>) =>
      Object.keys(entries).length <= VM_ACCESS_MAX_ENTRIES ||
      `At most ${VM_ACCESS_MAX_ENTRIES} entries.`,
  );

/**
 * What a thread does at a host: all requests, nothing, or only downloads. One that is `off` still
 * says how, or it would come back for all requests.
 */
const VmHostChoice = Schema.Union([
  Schema.Boolean,
  Schema.Struct({ ...VmDownloadAccess.fields, off: Schema.optionalKey(Schema.Literal(true)) }),
]);
export type VmHostChoice = typeof VmHostChoice.Type;

/** By allowlist entry, in lower case. Checked here since a key schema would drop a bad one silently. */
const byAllowlistEntry = <Value extends Schema.Top>(value: Value) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((entries: Readonly<Record<string, Value["Type"]>>) => {
      const invalid = Object.keys(entries).find(
        (entry) =>
          entry.length > VM_HOST_NAME_MAX_LENGTH ||
          entry !== entry.toLowerCase() ||
          !VM_NETWORK_HOST_PATTERN.test(entry),
      );
      return invalid === undefined || `${invalid} is not a lower-case host name or *.domain.`;
    }),
  );

/**
 * What a VM thread's access changes over its project's settings: `true` is on for this thread,
 * `false` off, and everything absent follows the settings as they are now. Its MCP server switches
 * are its `toolOverrides.mcpServers`, as on every thread. No limit on entries: a VM must be able to
 * lose more than it may be given (`addsTooManyVmEntries`).
 */
export const VmAccessOverrides = Schema.Struct({
  forge: Schema.optionalKey(VmForgeAccess),
  readableProjects: Schema.optionalKey(Schema.Record(ProjectId, Schema.Boolean)),
  /**
   * Threads the user handed over: the VM may read them until they are taken back. Never copied to
   * a VM that an agent starts (`withVmAccess`).
   */
  handedOver: Schema.optionalKey(Schema.Record(ThreadId, Schema.Literal(true))),
  /** A host that is off is never reachable, so a wildcard that covers it is off for the thread too. */
  network: Schema.optionalKey(byAllowlistEntry(VmHostChoice)),
  /** Settings' credentials the thread's requests go without. */
  credentials: Schema.optionalKey(byAllowlistEntry(Schema.Literal(false))),
});
export type VmAccessOverrides = typeof VmAccessOverrides.Type;

/**
 * A change to a thread's access, entry by entry, so two clients never undo each other's. Only
 * `null` follows the settings again. Any other value stays as chosen, also one the settings
 * already give, so a client sends only what the user changed.
 */
export const VmAccessChange = Schema.Struct({
  /** Everything follows the settings again, before the rest applies. */
  reset: Schema.optionalKey(Schema.Literal(true)),
  forge: Schema.optionalKey(Schema.NullOr(VmForgeAccess)),
  readableProjects: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)).check(boundedEntries<boolean | null>()),
  ),
  handedOver: Schema.optionalKey(
    Schema.Record(ThreadId, Schema.NullOr(Schema.Literal(true))).check(
      boundedEntries<true | null>(),
    ),
  ),
  network: Schema.optionalKey(
    byAllowlistEntry(Schema.NullOr(VmHostChoice)).check(boundedEntries<VmHostChoice | null>()),
  ),
  credentials: Schema.optionalKey(
    byAllowlistEntry(Schema.NullOr(Schema.Literal(false))).check(boundedEntries<false | null>()),
  ),
  /** Only servers opted into VM threads can be turned on. */
  mcpServers: Schema.optionalKey(
    Schema.Record(McpServerName, Schema.NullOr(Schema.Boolean)).check(
      boundedEntries<boolean | null>(),
    ),
  ),
});
export type VmAccessChange = typeof VmAccessChange.Type;

/** Where a value comes from: the environment's settings, the project's, or the thread's own. */
export const VmAccessSource = Schema.Literals(["environment", "project", "thread"]);
export type VmAccessSource = typeof VmAccessSource.Type;

const VmAccessSwitch = {
  on: Schema.Boolean,
  /** What the settings give, which the entry returns to when the thread's change is reset. */
  inherited: Schema.Boolean,
  source: VmAccessSource,
};

/** What a VM thread may reach now, or what a new one in the project would, with every value's source. */
export const VmAccessView = Schema.Struct({
  /** The access is a VM's: `threads` others work in it too, and `changed` says it has own choices. */
  shared: Schema.optionalKey(Schema.Struct({ threads: Schema.Int, changed: Schema.Boolean })),
  /** VMs were made for its tasks, which lose what this one loses. */
  startedVms: Schema.optionalKey(Schema.Literal(true)),
  forge: Schema.Struct({
    value: VmForgeAccess,
    inherited: VmForgeAccess,
    source: VmAccessSource,
  }),
  readableProjects: Schema.Array(Schema.Struct({ projectId: ProjectId, ...VmAccessSwitch })),
  handedOver: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      /** Absent while a client waits for the server's answer, and for a deleted thread. */
      title: Schema.optionalKey(Schema.String),
      /** Why it can't be read all the same. */
      unreadable: Schema.optionalKey(Schema.Literals(["deleted", "host"])),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  network: Schema.Array(
    Schema.Struct({
      entry: Schema.String,
      ...VmAccessSwitch,
      /** A wildcard that is off because it covers this entry, which the thread turned off. */
      blockedBy: Schema.optionalKey(Schema.String),
      /** Download only while on; absent for all requests. For one that is off, how it comes back. */
      download: Schema.optionalKey(VmDownloadAccess),
      /** What the settings say of that, which it returns to when the thread's change is reset. */
      inheritedDownload: Schema.optionalKey(VmDownloadAccess),
    }),
  ),
  credentials: Schema.Array(
    Schema.Struct({
      entry: Schema.String,
      /** Absent for one the thread turned off that the settings no longer have. */
      scheme: Schema.optionalKey(VmNetworkCredentialScheme),
      name: Schema.optionalKey(Schema.String),
      ...VmAccessSwitch,
      /** False while the network rows let nothing it is for through, so it is never sent. */
      reachable: Schema.Boolean,
    }),
  ),
  /** What the user gave this VM alone, by answering a request from it. */
  given: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        host: Schema.String,
        scheme: VmNetworkCredentialScheme,
        name: Schema.optionalKey(Schema.String),
        /** False while the network rows don't let its host through. */
        reachable: Schema.Boolean,
        /** The settings' credential, on or off, that goes before it, so it is not sent. */
        replacedBy: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /**
   * What the user raised for this VM's agents and those of all VMs it shares its limits with.
   * `setting` is what holds again once that ends.
   */
  taskRaise: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ limit: VmRaisableTaskLimit, value: VmTaskLimit, setting: Schema.Int }),
    ),
  ),
  /** The servers opted into VM threads. */
  mcpServers: Schema.Array(
    Schema.Struct({
      name: McpServerName,
      ...VmAccessSwitch,
      /** One the thread chose that isn't opted in, or no longer: off, and only to be dropped. */
      unavailable: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
});
export type VmAccessView = typeof VmAccessView.Type;

export const VmAccessGetInput = Schema.Union([
  Schema.Struct({ threadId: ThreadId }),
  /** What a new thread in the project gets, with a draft's own change applied. */
  Schema.Struct({ projectId: ProjectId, change: Schema.optionalKey(VmAccessChange) }),
]);
export type VmAccessGetInput = typeof VmAccessGetInput.Type;

export const VmAccessUpdateInput = Schema.Struct({
  threadId: ThreadId,
  change: VmAccessChange,
  /** Hosts whose given credential the VM loses, for good. */
  removeGiven: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(VM_ACCESS_MAX_ENTRIES)),
  ),
  /** Raised task limits that follow the settings again, from the next start on. */
  endTaskRaise: Schema.optionalKey(Schema.Array(VmRaisableTaskLimit)),
});
export type VmAccessUpdateInput = typeof VmAccessUpdateInput.Type;

export class VmAccessError extends Schema.TaggedError<VmAccessError>()("VmAccessError", {
  reason: Schema.Literals([
    "not-vm",
    "not-found",
    "unknown-project",
    "unknown-mcp-server",
    "unknown-thread",
    "host-thread",
    "too-many-entries",
    "failed",
  ]),
  /** The project, server or thread it is about. */
  detail: Schema.optionalKey(TrimmedNonEmptyString),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-vm":
        return "Only a VM thread has its own access.";
      case "not-found":
        return "This thread no longer exists.";
      case "unknown-project":
        return `There is no project ${this.detail ?? ""} to read.`;
      case "unknown-mcp-server":
        return `VM threads may not use an MCP server called ${this.detail ?? ""}.`;
      case "unknown-thread":
        return `There is no thread ${this.detail ?? ""} to hand over.`;
      case "host-thread":
        return `"${this.detail ?? ""}" doesn't run in a VM, and a VM can only read threads that do.`;
      case "too-many-entries":
        return "This thread changes too many access entries.";
      case "failed":
        return "Could not read or change the thread's access.";
    }
  }
}

/**
 * Why VMs can't run here. `flatpak-sandbox`: this server runs in the Flatpak sandbox and can't use
 * its host VM broker; `VmAvailability.broker` says why.
 */
export const VmUnavailableReason = Schema.Literals([
  "unsupported-platform",
  "flatpak-sandbox",
  "guest-agent-missing",
  "kvm-unavailable",
  "systemd-user-manager-missing",
  "rootfs-missing",
  "kernel-missing",
  "firecracker-missing",
  "host-tool-missing",
]);
export type VmUnavailableReason = typeof VmUnavailableReason.Type;

/**
 * Every T3 MCP tool a VM thread may list or call; the rest, any added later included, are refused.
 * Each acts on the caller, its own tasks or its project's repository, or reads threads the user let
 * its VM read. A tool that could do more has a form for VM threads (`VmThreadsToolkit` and others).
 * HTML pages are drawn from the guest's files in the host's sandboxed browser.
 */
export const VM_THREAD_TOOLS: ReadonlySet<string> = new Set([
  "send_to_user",
  "t3_submit_output",
  "t3_background_wait",
  "html_preview",
  "html_render",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_send",
  "t3_pending_request",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_read",
  "request_secret",
  "request_task_limit",
  "pull_request_list",
  "pull_request_read",
  "pull_request_create",
  "ci_logs",
  "watch_pull_request",
  "unwatch_pull_request",
]);

/**
 * The server's upkeep of its VM image, absent while current or on a development server. The first
 * VM start fetches a `missing` one (`building`); a `failed` one, the next. Only servers that built
 * the image report a missing tool (`outdated`, or `missing` with a `detail`), which blocks starts.
 * `detail`: the error, or the tool.
 */
export const VmImageStatus = Schema.Struct({
  status: Schema.Literals(["missing", "building", "updating", "failed", "outdated"]),
  detail: Schema.optionalKey(Schema.String),
  /** A failed download's `build.log`, in the image's folder. */
  log: Schema.optionalKey(Schema.String),
});
export type VmImageStatus = typeof VmImageStatus.Type;

/**
 * How a VM's Firecracker is confined on the host, strongest first. `isolated`: its own
 * subordinate uid, no groups, in a bubblewrap jail under Landlock. `contained`: the user's own
 * uid in a sandboxed user unit, under Landlock.
 */
export const VmIsolationLevel = Schema.Literals(["isolated", "contained"]);
export type VmIsolationLevel = typeof VmIsolationLevel.Type;

/**
 * Why VMs don't run isolated, or, without a `level`, why none start. `launcher-missing`: no
 * `f10-vm-launch`, or it failed.
 */
export const VmIsolationReason = Schema.Literals([
  "launcher-missing",
  "landlock-unavailable",
  "userns-unavailable",
  "subids-missing",
]);
export type VmIsolationReason = typeof VmIsolationReason.Type;

/**
 * What a command on the server's host must do for isolated VMs; clients build it
 * (`@t3tools/shared/hostCommands`). `subids`: give the user the subordinate ids from `first`.
 */
export const VmIsolationFix = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("launcher-package"),
    /** The apt suite of the server's own release track, which the launcher must match. */
    suite: Schema.Literals(["stable", "nightly"]),
  }),
  Schema.Struct({ type: Schema.Literal("subids"), first: Schema.Int }),
]);
export type VmIsolationFix = typeof VmIsolationFix.Type;

/** The level a VM start uses now; absent when the server refuses to start VMs, for `reason`. */
export const VmIsolation = Schema.Struct({
  level: Schema.optionalKey(VmIsolationLevel),
  reason: Schema.optionalKey(VmIsolationReason),
  detail: Schema.optionalKey(Schema.String),
  /** What fixes `reason`. */
  fix: Schema.optionalKey(VmIsolationFix),
});
export type VmIsolation = typeof VmIsolation.Type;

/**
 * Why a sandboxed server can't use its host VM broker. `missing`: not installed, or not
 * answering. `other-version`: it is from another F10 Code version. `other-home`: it manages
 * another home's VMs than this server's.
 */
export const VmBrokerProblem = Schema.Literals(["missing", "other-version", "other-home"]);

export const VmBrokerStatus = Schema.Struct({
  problem: VmBrokerProblem,
  detail: Schema.optionalKey(Schema.String),
  /** This server's Flatpak branch, whose broker installing on the host fixes it. */
  installBranch: Schema.optionalKey(Schema.String),
});
export type VmBrokerStatus = typeof VmBrokerStatus.Type;

/**
 * What a command on the server's host must do so its user may open /dev/kvm; clients build it
 * (`@t3tools/shared/hostCommands`). `launcher-package`: on Ubuntu, whose isolated VMs need it too.
 */
export const VmKvmFix = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("launcher-package"),
    /** The apt suite of the server's own release track, which the launcher must match. */
    suite: Schema.Literals(["stable", "nightly"]),
  }),
  Schema.Struct({ type: Schema.Literal("kvm-group") }),
]);
export type VmKvmFix = typeof VmKvmFix.Type;

/** Whether this server can run VM threads; `detail` names the missing file, tool or device. */
export const VmAvailability = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.optionalKey(VmUnavailableReason),
  detail: Schema.optionalKey(Schema.String),
  /** With `kvm-unavailable`: /dev/kvm refuses the server's user, which this fixes. */
  kvmFix: Schema.optionalKey(VmKvmFix),
  /** With `flatpak-sandbox`; a field of its own so clients that predate it still decode. */
  broker: Schema.optionalKey(VmBrokerStatus),
  image: Schema.optionalKey(VmImageStatus),
  /** Absent where VMs can never run, and from servers that predate isolation levels. */
  isolation: Schema.optionalKey(VmIsolation),
});
export type VmAvailability = typeof VmAvailability.Type;

/**
 * Names a VM: the id of the thread it was made for, which keeps naming it once that thread is
 * deleted while others still work there. Never a thread to act on.
 */
export const VmId = TrimmedNonEmptyString.pipe(Schema.brand("VmId"));
export type VmId = typeof VmId.Type;

/** The agents that VMs run. The server lists every other one as unavailable, and clients offer none. */
export const VM_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("acpRegistry"),
]);
export const isVmDriver = (driver: ProviderDriverKind) => VM_DRIVERS.has(driver);

/**
 * Agents of the ACP Registry that VMs run. All of them share one driver, so that alone doesn't say
 * whether an instance can run. Each instance keeps a sign-in of its own, so one can be added again.
 */
const VM_ACP_AGENTS: ReadonlySet<string> = new Set(["opencode"]);
export const isVmAcpAgent = (agentId: string) => VM_ACP_AGENTS.has(agentId);

/** The VM a VM thread works in. */
export const threadVmId = (thread: {
  readonly id: ThreadId;
  readonly vmId?: VmId | undefined;
}): VmId => thread.vmId ?? VmId.make(thread.id);

/** Where a VM's repository is in its guest. */
export const VM_WORKSPACE_PATH = "/workspace";

/** The guest folder for the Git worktrees of a VM's threads, on its persistent disk. */
export const VM_WORKTREES_PATH = "/home/agent/worktrees";
/** The server names the folder, in characters that need no quoting anywhere. */
export const VmWorktreePath = Schema.String.check(
  Schema.isPattern(/^\/home\/agent\/worktrees\/[A-Za-z0-9][A-Za-z0-9-]{0,99}$/u),
);

/** The guest folder a VM thread works in: `/workspace`, or its own Git worktree. */
export const vmThreadFolder = (thread: { readonly vmWorktreePath?: string | undefined }): string =>
  thread.vmWorktreePath ?? VM_WORKSPACE_PATH;

const VM_MEMBER_FILE = /^(?:\/workspace|\/home\/agent\/worktrees\/[^/]+)\/./u;
/** Whether an absolute guest path can be a file in the folder of one of a VM's threads. */
export const isVmThreadFolderFile = (path: string): boolean => VM_MEMBER_FILE.test(path);

const VM_WORKSPACE_CWD = /^vm-thread:(.+)$/su;
const VM_WORKTREE_CWD = /^vm-worktree:([A-Za-z0-9-]+):(.+)$/su;
const isThreadId = Schema.is(ThreadId);

/**
 * The `cwd` that names a VM thread's guest folder to the file RPCs. No host path matches it, so a
 * host service handed it fails instead of reading the project folder. The worktree in it is for
 * clients to show; the server goes by the thread.
 */
export const vmWorkspaceCwd = (threadId: ThreadId, vmWorktreePath?: string): string =>
  vmWorktreePath === undefined
    ? `vm-thread:${threadId}`
    : `vm-worktree:${vmWorktreePath.slice(VM_WORKTREES_PATH.length + 1)}:${threadId}`;

/** The thread whose guest workspace `cwd` names, if it names one. */
export const vmWorkspaceThreadId = (cwd: string): ThreadId | undefined => {
  const threadId = VM_WORKSPACE_CWD.exec(cwd)?.[1] ?? VM_WORKTREE_CWD.exec(cwd)?.[2];
  return isThreadId(threadId) ? threadId : undefined;
};

/** The guest folder `cwd` stands for, if it names a VM thread's. */
export const vmWorkspaceCwdFolder = (cwd: string): string | undefined => {
  if (vmWorkspaceThreadId(cwd) === undefined) return undefined;
  const worktree = VM_WORKTREE_CWD.exec(cwd)?.[1];
  return worktree === undefined ? VM_WORKSPACE_PATH : `${VM_WORKTREES_PATH}/${worktree}`;
};

/**
 * A thread's VM, derived from its disk and process, never persisted (see
 * `docs/internals/18_vm-threads.md`). `absent`: no disk, never made or deleted.
 */
export const VmState = Schema.Struct({
  status: Schema.Literals(["absent", "stopped", "starting", "running", "stopping"]),
  /**
   * What a start waits for: `image`, the server updating the VM image; `setup`, the project's
   * VM setup running.
   */
  waitingFor: Schema.optionalKey(Schema.Literals(["image", "setup"])),
  /** While waiting for `image`: the whole percent downloaded, once the server knows its size. */
  imageProgress: Schema.optionalKey(Schema.Number),
  /** On `stopped`: it saved its memory, and the next start resumes what it was running. */
  hibernated: Schema.optionalKey(Schema.Literal(true)),
  /** On `absent`: the thread had a VM until Delete VM removed it. */
  deleted: Schema.optionalKey(Schema.Literal(true)),
  /** A new VM that doesn't have the thread's branch yet, so its files are not the thread's. */
  checkingOut: Schema.optionalKey(Schema.Literal(true)),
  /** The level it runs at, or its disk's home's, once it has one. */
  isolation: Schema.optionalKey(VmIsolationLevel),
  /** Other threads work in this VM, or also in the thread's `folder`. */
  shared: Schema.optionalKey(Schema.Literals(["vm", "folder"])),
  /** The user gave this VM credentials of its own, which go with it. */
  givenCredentials: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The hosts the VM may reach now, by which clients load what the guest wrote. It has download-only
   * hosts too, so use it for nothing but a `GET` that no page of the guest's can change. Absent, so
   * nothing is allowed, while it can't be read and from older servers.
   */
  allowlist: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * What the pages of the VM's servers, open now, were refused at hosts that are still download
   * only. From the browser's proxy, never from a page.
   */
  previewBlocked: Schema.optionalKey(Schema.Array(VmPageBlockedHost)),
  /** Why the last boot failed or the VM stopped by itself; cleared by the next boot. */
  failure: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.Literals(["in-use", "disk", "start", "connect", "exited"]),
      message: Schema.String,
    }),
  ),
});
export type VmState = typeof VmState.Type;

export const VmThreadInput = Schema.Struct({ threadId: ThreadId });

/** An agent is working in the thread's VM; the VM was left as it was. */
export class ThreadVmRunActiveError extends Schema.TaggedError<ThreadVmRunActiveError>()(
  "ThreadVmRunActiveError",
  {
    threadId: ThreadId,
    /** The agent is that of another thread in the same VM. */
    otherThread: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.otherThread
      ? "Another thread's agent is working in this VM. Stop its turn first."
      : "This thread's agent is working in its VM. Stop the turn first.";
  }
}

export class ThreadVmStopError extends Schema.TaggedError<ThreadVmStopError>()(
  "ThreadVmStopError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to stop the thread's VM.";
  }
}

/** Opening a VM thread in the user's editor failed; `reason` says why. */
export class ThreadVmEditorError extends Schema.TaggedError<ThreadVmEditorError>()(
  "ThreadVmEditorError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["disabled", "not-vm", "sign-in", "sandbox", "fence", "failed"]),
    detail: Schema.optional(Schema.String),
    /** With `sign-in`: the keys Zed offered and the VM refused. */
    offeredKeys: Schema.optional(
      Schema.Array(
        Schema.Struct({
          ...VmEditorSshKey.fields,
          /** A GitHub account of the user's that lists this key. */
          githubAccount: Schema.optional(Schema.String),
        }),
      ),
    ),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Opening VM threads in Zed is turned off in Settings → VM threads.";
      case "not-vm":
        return "Only a VM thread opens in Zed this way.";
      case "sign-in":
        return `Zed could not sign in to the VM${
          this.offeredKeys?.length
            ? ` with the keys it offered (${this.offeredKeys.map((key) => key.fingerprint).join(", ")}): confirm which is yours in F10 Code`
            : ": ssh offered no key, or the VM's host key was refused"
        }.`;
      case "sandbox":
        return "Opening VM threads in Zed is not available in the Flatpak sandbox yet.";
      case "fence":
        return "Opening VM threads in Zed is not available yet on servers that run behind f10-gateway: Zed can't reach their network.";
      case "failed":
        return `Could not open the thread's VM in Zed${this.detail ? `: ${this.detail}` : "."}`;
    }
  }
}

/** Remove VM setup failed, or the server has no host VM broker to remove (not sandboxed). */
export class VmSetupRemoveError extends Schema.TaggedError<VmSetupRemoveError>()(
  "VmSetupRemoveError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Could not remove the VM setup: ${this.detail}`;
  }
}

export class ThreadVmDeleteError extends Schema.TaggedError<ThreadVmDeleteError>()(
  "ThreadVmDeleteError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to delete the thread's VM.";
  }
}
