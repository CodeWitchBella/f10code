/**
 * The config and instructions a VM thread's Codex gets, rebuilt from what upstream's adapter makes
 * for a Codex on the host. There they hold T3's MCP token, the user's MCP commands with their
 * variables, and the names of tools that a VM thread can't call.
 */
import { codexVmOrchestrationSections } from "@t3tools/provider-core/server/orchestrationInstructions";
import { MCP_DIRECT_TOOLS_HEADER } from "@t3tools/provider-core/server/mcpSession";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { VM_MCP_URL, vmUserMcpUrl } from "@t3tools/vm-firecracker/proxy";
import * as Predicate from "effect/Predicate";

import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";

export const pickKeys = (value: object, keys: ReadonlySet<string>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keys.has(key)));

const PLAIN_KEYS: ReadonlySet<string> = new Set([
  "tools.update_plan.enabled",
  "mcp_optional_startup_grace_ms",
  "features.concurrent_reasoning_summaries",
  "features.mcp_tool_list_changed",
  "features.async_compaction",
  "suppress_unstable_features_warning",
  "model_reasoning_effort",
  `shell_environment_policy.set.${AGENT_THREAD_ENV}`,
]);

/** T3's own servers: a second one offers a few tools as plain calls. */
const T3_SERVERS: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);
const T3_SERVER_KEYS: ReadonlySet<string> = new Set([
  "tool_timeout_sec",
  "enabled_tools",
  "disabled_tools",
  "omit_tools_from",
]);

const mcpServerName = (key: string) => /^mcp_servers\.([^.]+)$/u.exec(key)?.[1];

/**
 * T3's servers go through the guest proxy, which adds the token, and so do the user's commands,
 * which run on the host. The user's HTTP servers never cross. A server of the project's own keeps
 * its name: Codex refuses a command and a URL merged into one.
 */
const guestMcpServer = (name: string, server: unknown, projectServers: ReadonlySet<string>) => {
  if (!Predicate.isObject(server)) return undefined;
  if (T3_SERVERS.has(name)) {
    const direct =
      Predicate.hasProperty(server, "http_headers") &&
      Predicate.hasProperty(server.http_headers, MCP_DIRECT_TOOLS_HEADER);
    return {
      url: VM_MCP_URL,
      ...pickKeys(server, T3_SERVER_KEYS),
      ...(direct ? { http_headers: { [MCP_DIRECT_TOOLS_HEADER]: "1" } } : {}),
    };
  }
  return Predicate.hasProperty(server, "command") && !projectServers.has(name)
    ? { url: vmUserMcpUrl(name) }
    : undefined;
};

/** What may reach the guest of the config upstream's adapter makes for a thread. */
export const guestConfig = (config: object, projectServers: ReadonlySet<string>) =>
  Object.fromEntries(
    Object.entries(config).flatMap(([key, value]: [string, unknown]) => {
      if (PLAIN_KEYS.has(key)) return [[key, value]];
      // What the user turned off, by name.
      if (key === "skills" || (/^mcp_servers\.[^.]+\.enabled$/u.test(key) && value === false)) {
        return [[key, value]];
      }
      const name = mcpServerName(key);
      const server = name === undefined ? undefined : guestMcpServer(name, value, projectServers);
      return server === undefined ? [] : [[key, server]];
    }),
  );

/** The instructions sent with each turn, with what T3 can do for a VM thread in place of a host's. */
export const guestAdditionalContext = (context: object, nativeSubagents: boolean) => {
  const kept = Object.entries(context).flatMap(([key, entry]: [string, unknown]) => {
    if (!Predicate.hasProperty(entry, "kind") || !Predicate.hasProperty(entry, "value")) return [];
    if (entry.kind === "untrusted" || key === "t3_code_workspace") return [[key, entry]];
    if (key !== "t3_code_runtime" || typeof entry.value !== "string") return [];
    // It names pull request and issue tools, which a VM thread can't call.
    const value = entry.value.replace(`\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`, "");
    return [[key, { ...entry, value }]];
  });
  const sections = Object.keys(context).some((key) => key.startsWith("t3_code_orchestration_"))
    ? codexVmOrchestrationSections(nativeSubagents)
    : [];
  return {
    ...Object.fromEntries(
      sections.map((value, index) => [
        `t3_code_orchestration_0${index + 1}`,
        { kind: "application", value },
      ]),
    ),
    ...Object.fromEntries(kept),
  };
};
