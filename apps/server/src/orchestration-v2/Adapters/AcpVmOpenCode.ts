/**
 * How OpenCode runs in a login VM: with T3 Code's tools, and of its own only those that can't touch
 * the VM. The config is on the read-only drive, at the place that OpenCode reads as managed by an
 * administrator, whose settings and policies win over all others, an account's included.
 */
import { makeOpenCodeDrives, OPENCODE_VERSION } from "@t3tools/vm-firecracker/opencode";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { VmLoginRecipe } from "../../vm/VmLoginAgents.ts";
import { T3_SERVER, USER_SERVER, WORK_SERVER } from "./AcpVmLoginTools.ts";

const rule = (effect: "allow" | "deny", action: string, resource = "*") => ({
  action,
  resource,
  effect,
});
/** Its own tools, by their exact names: `question` only asks the user what the model wrote. */
const OWN_TOOLS: ReadonlyArray<string> = ["question"];
// OpenCode names a server's tools `<server>_<tool>`. The last rule that fits decides.
const TOOLS = [`${WORK_SERVER}_*`, `${T3_SERVER}_*`, `${USER_SERVER}*`, ...OWN_TOOLS];
/** Without the tools that it has with these rules, for runs that are no thread's. */
const WITHOUT_TOOLS = JSON.stringify({
  plugins: OWN_TOOLS.map((tool) => `-opencode.tool.${tool}`),
});
const permissions = [rule("deny", "*"), ...TOOLS.map((tool) => rule("allow", tool))];
/** A plan changes no files with these, as with OpenCode's own. A command still can. */
const CHANGES_FILES = ["write", "edit"].map((tool) => `${WORK_SERVER}_${tool}`);

const CONFIG = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
  update: "disable",
  share: "disabled",
  snapshots: false,
  automations: false,
  warming: false,
  formatter: false,
  lsp: false,
  permissions,
  // Another file could give an agent more than the rules for all of them.
  default_agent: "build",
  agents: {
    build: { permissions },
    plan: { permissions: [...permissions, ...CHANGES_FILES.map((tool) => rule("deny", tool))] },
    // T3 Code makes its own titles, and this would ask another model than the thread's.
    title: { disabled: true },
  },
  // Settings of other files are added to these. Without these plugins none can add a local MCP
  // server or a command, whose template can run a program. Commands and the memory would also work on
  // after a turn. A provider's package and a token command can't be turned off here.
  plugins: ["config.command", "config.mcp", "command", "goal", "home-memory"].map(
    (plugin) => `-opencode.${plugin}`,
  ),
  policies: [
    rule("deny", "tool.use"),
    // What it matches is the tool's name, a colon and what the call is about.
    ...TOOLS.map((tool) => rule("allow", "tool.use", tool.endsWith("*") ? tool : `${tool}:*`)),
    rule("deny", "mcp.use"),
    ...[WORK_SERVER, T3_SERVER, `${USER_SERVER}*`].map((name) => rule("allow", "mcp.use", name)),
    ...["plugin.use", "skill.use", "websearch.use", "experimental.server.pair"].map((action) =>
      rule("deny", action),
    ),
  ],
});

// Two that make or update their shared database at once, as two new threads' do, fail. So the first
// start of a version does that alone.
const DATABASE_FIRST = `exec 9<> "$HOME/.t3-opencode-version"
flock 9
if [ "$(cat <&9)" != "${OPENCODE_VERSION}" ] && timeout 30 /opt/claude/opencode models --standalone >/dev/null 2>&1 </dev/null 9>&-; then
  echo "${OPENCODE_VERSION}" > "$HOME/.t3-opencode-version"
fi
exec 9>&-`;

// OpenCode looks for managed config only in /etc, which the VM's user can't write. So this process
// gets an /etc of its own, with the drive in that place. It doesn't start without the config.
// The VM's /dev/shm could take half of the computer's memory, so it also gets a small one.
const WITH_MANAGED_CONFIG = `mkdir -p /tmp/.etc
mount --rbind /etc /tmp/.etc
mount -t tmpfs etc /etc
ln -s /tmp/.etc/* /etc/
ln -s /opt/claude /etc/opencode
echo '${WITHOUT_TOOLS}' > /etc/opencode-without-tools.json
mount -o remount,ro /etc
mount -t tmpfs -o mode=1777,nosuid,nodev,size=256M shm /dev/shm
[ -r /etc/opencode/opencode.json ]
${DATABASE_FIRST}
exec setpriv --inh-caps=-all --ambient-caps=-all "$@"`;

/** OpenCode with `args`, which are fixed texts: no shell reads them. */
export const openCodeCommand = (...args: ReadonlyArray<string>) => [
  "unshare",
  "--mount",
  "--map-current-user",
  "--keep-caps",
  "/bin/sh",
  "-ec",
  WITH_MANAGED_CONFIG,
  "sh",
  "/opt/claude/opencode",
  ...args,
];

export const OPENCODE_ENV = {
  // Instead of the one in the home, which the sign-in's VM keeps.
  OPENCODE_CONFIG_DIR: "/opt/claude",
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
};
// Models without an account, whose hosts may use what they are sent.
const WITHOUT_FREE_MODELS = { OPENCODE_DISABLE_FREE_MODELS: "1" };

// It holds a lock while it asks for a new token, and touches it every 20 seconds. `$agent` are its processes.
const RENEWING = `for lock in $(find "$HOME/.local/state/opencode/locks" -mindepth 1 -maxdepth 1 -name '*.lock' 2>/dev/null); do
  [ -n "$(find "$lock" -mmin -1 2>/dev/null)" ] || continue
  holder=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "$lock/meta.json" 2>/dev/null)
  [ -n "$holder" ] || exit 0
  case " $(echo $agent) " in *" $holder "*) exit 0 ;; esac
done
exit 1`;

const TOOL_NAME = new RegExp(
  `^(${WORK_SERVER}|${T3_SERVER}|${USER_SERVER.slice(0, -1)})_(.+)$`,
  "u",
);
const toolOf: VmLoginRecipe["toolOf"] = ({ name }) => {
  if (typeof name === "string" && OWN_TOOLS.includes(name))
    return { server: "opencode", tool: name };
  const [, server, tool] = TOOL_NAME.exec(typeof name === "string" ? name : "") ?? [];
  return server === undefined || tool === undefined ? undefined : { server, tool };
};

const minutesOf = (milliseconds: number) => {
  const minutes = Math.ceil(milliseconds / 60_000);
  return minutes < 120 ? `${minutes} min` : `${Math.ceil(minutes / 60)} hours`;
};
const waitOf = (milliseconds: unknown) =>
  typeof milliseconds === "number" && milliseconds > 0
    ? ` Try again in ${minutesOf(milliseconds)}.`
    : "";

const explain: VmLoginRecipe["explain"] = ({ code, message, data }) => {
  const { errorName, retryAfterMs } = data;
  const said = message.replace(/^Internal error: /u, "");
  if (code === -32000) {
    return "The provider of this model refused OpenCode's sign-in: it is missing or has ended. Sign in again, then send the message again.";
  }
  switch (errorName) {
    case "CatalogNotReady":
      return "OpenCode has no model to use, because it isn't signed in to a provider.";
    case "ServerUnavailable":
      return "OpenCode ended unexpectedly. Send the message again.";
    case "provider.free-limit":
      return `The limit for models without an account is used up.${waitOf(retryAfterMs)} Or pick a model of a provider that you signed in to.`;
    case "provider.quota":
      return `Your limit with this model's provider is used up.${waitOf(retryAfterMs)} The provider said: ${said}`;
    default:
      return said;
  }
};

const LONG_WAIT_MS = 30_000;
const Retry = Schema.Struct({
  sessionUpdate: Schema.Literal("session_info_update"),
  _meta: Schema.Struct({
    "opencode/retry": Schema.Struct({
      nextRetryAt: Schema.DateTimeUtcFromString,
      error: Schema.Struct({ message: Schema.String }),
    }),
  }),
});
const decodeRetry = Schema.decodeUnknownOption(Retry);

// It waits up to 15 minutes for a provider's limit, ten times, and says so only here.
const notice: VmLoginRecipe["notice"] = (update) => {
  const retry = Option.getOrUndefined(decodeRetry(update))?._meta["opencode/retry"];
  if (retry === undefined) return undefined;
  const wait =
    DateTime.toEpochMillis(retry.nextRetryAt) - DateTime.toEpochMillis(DateTime.nowUnsafe());
  return wait < LONG_WAIT_MS
    ? undefined
    : `(This model's provider can't answer now and asks to wait: ${retry.error.message.slice(0, 500)}. OpenCode tries again in ${minutesOf(wait)}. You can stop it.)`;
};

// It can name another tool than the model did, as `shell` for `bash`.
const NO_SUCH_TOOL =
  /^No tool named "[^"\n]*" is currently available\. Please use a tool from the available tool list\.$/u;

export const openCodeRecipe = {
  agent: "opencode",
  command: openCodeCommand("acp"),
  env: { ...OPENCODE_ENV, ...WITHOUT_FREE_MODELS },
  ownEnv: { OPENCODE_CONFIG: "/etc/opencode-without-tools.json" },
  toolOf,
  neverRan: (answer) => NO_SUCH_TOOL.test(answer),
  renewing: RENEWING,
  commands: new Set(["compact"]),
  defaultMode: "build",
  explain,
  notice,
} satisfies Omit<VmLoginRecipe, "drive" | "hosts">;

/** The drives that go with the recipe. */
export const openCodeDrives = (options: {
  /** `<T3 home>/vm/opencode`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) => makeOpenCodeDrives({ ...options, config: CONFIG });

export const openCodeDrive = (options: Parameters<typeof openCodeDrives>[0]) =>
  Effect.flatMap(openCodeDrives(options), ({ ensure }) => ensure);
