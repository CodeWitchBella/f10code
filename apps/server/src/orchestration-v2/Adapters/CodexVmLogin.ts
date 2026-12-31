/** What a guest's Codex is set up with to use the host's login, which it never gets. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmId } from "@t3tools/contracts/vm";
import type {
  ProviderInstance,
  ProviderVmApiCredential,
} from "@t3tools/provider-core/server/driver";
import {
  VM_CODEX_API_URL,
  VM_CODEX_CHATGPT_URL,
  VM_CODEX_OPENAI_URL,
} from "@t3tools/vm-firecracker/proxy";
import {
  VM_GUEST_CREDENTIAL_PLACEHOLDER,
  VM_GUEST_HOME,
  vmGuestProxyEnv,
} from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { HOST_THREADS_REFUSED } from "../../hostThreads.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";

export const GUEST_CODEX_HOME = `${VM_GUEST_HOME}/.codex`;

/** Why Codex can't do something in a VM thread, in words for its user. */
export class CodexVmRefusedError extends Schema.TaggedError<CodexVmRefusedError>()(
  "CodexVmRefusedError",
  {
    reason: Schema.Literals(["attachments", "host", "signedOut", "loginChanged", "login", "ended"]),
    /** Why the host's login can't be used, for `login`. */
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "host":
        return HOST_THREADS_REFUSED;
      case "attachments":
        return "T3 Code could not copy this message's attachments into the thread's VM. Send the message again.";
      case "loginChanged":
        return "The T3 Code host has another kind of Codex login now, so Codex restarts in this VM. Send the message again.";
      case "ended":
        return "Codex ended in this thread's VM. Send the message again.";
      case "login":
        return this.detail ?? "Codex's login on the T3 Code host can't be used in a VM thread.";
      case "signedOut":
        return "Codex is not signed in on the T3 Code host. Sign in to it there, then send the message again.";
    }
  }
}

/** The logins that a guest's Codex can be set up for, each with a placeholder of its kind. */
export type GuestLogin = Extract<
  ProviderVmApiCredential["type"],
  "chatgpt" | "openAiKey" | "openAiSharing"
>;

export const hostLogin = Effect.fn("CodexVm.hostLogin")(function* (
  credential: ProviderInstance["vmApiCredential"],
) {
  const found = yield* credential?.({ refresh: false }) ?? Effect.undefined;
  switch (found?.type) {
    case "chatgpt":
    case "openAiKey":
    case "openAiSharing":
      return found.type;
    case "refused":
      return yield* new CodexVmRefusedError({ reason: "login", detail: found.message });
    default:
      return yield* new CodexVmRefusedError({ reason: "signedOut" });
  }
});

const base64Url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Codex reads the plan and the expiry from a login's token without checking who signed it. It has no
// account id: Codex would put one in its requests, and the account is the host's to name.
const PLACEHOLDER_TOKEN = [
  base64Url({ alg: "none" }),
  base64Url({
    email: "vm@t3.internal",
    exp: Date.UTC(2100, 0) / 1000,
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "pro",
      chatgpt_user_id: VM_GUEST_CREDENTIAL_PLACEHOLDER,
    },
  }),
  base64Url(VM_GUEST_CREDENTIAL_PLACEHOLDER),
].join(".");
/** What the guest's Codex takes for a ChatGPT login. The host's proxy swaps in the real one. */
const CHATGPT_LOGIN = JSON.stringify({
  auth_mode: "chatgpt",
  tokens: {
    id_token: PLACEHOLDER_TOKEN,
    access_token: PLACEHOLDER_TOKEN,
    refresh_token: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  },
  last_refresh: "2100-01-01T00:00:00Z",
});
const API_KEY_LOGIN = JSON.stringify({
  auth_mode: "apikey",
  OPENAI_API_KEY: VM_GUEST_CREDENTIAL_PLACEHOLDER,
});

const tomlString = (value: string) => JSON.stringify(value);
/** Each kind of login in the guest: its auth.json, and the config that goes with it. */
const GUEST_LOGINS: Record<
  GuestLogin,
  { readonly authJson: string; readonly config: Readonly<Record<string, string>> }
> = {
  chatgpt: {
    authJson: CHATGPT_LOGIN,
    config: { openai_base_url: tomlString(VM_CODEX_OPENAI_URL) },
  },
  openAiKey: {
    authJson: API_KEY_LOGIN,
    config: { openai_base_url: tomlString(VM_CODEX_API_URL) },
  },
  // What CodexManagedRuntime.ts gives a Codex on the host, with a placeholder for its token command.
  openAiSharing: {
    authJson: API_KEY_LOGIN,
    config: {
      model_provider: tomlString("openai_token_sharing"),
      "model_providers.openai_token_sharing": `{${[
        `name="OpenAI Token Sharing"`,
        `base_url=${tomlString(VM_CODEX_API_URL)}`,
        `model_catalog_url=${tomlString(`${VM_CODEX_API_URL}/models`)}`,
        `wire_api="responses"`,
        "requires_openai_auth=false",
        "supports_websockets=false",
        `experimental_bearer_token=${tomlString(VM_GUEST_CREDENTIAL_PLACEHOLDER)}`,
      ].join(",")}}`,
      "features.api_key_model_discovery": "true",
      "features.multi_agent": "false",
      "features.multi_agent_v2": "false",
      "agents.enabled": "false",
    },
  },
};
export const guestAuthJson = (login: GuestLogin) => GUEST_LOGINS[login].authJson;
export const guestCodexConfigArgs = (login: GuestLogin) => [
  ...Object.entries({
    ...GUEST_LOGINS[login].config,
    chatgpt_base_url: tomlString(VM_CODEX_CHATGPT_URL),
    // Requests the proxy would refuse, and report in the thread.
    "analytics.enabled": "false",
    "feedback.enabled": "false",
    check_for_update_on_startup: "false",
  }).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
  // Both come from the ChatGPT account, through requests the proxy refuses.
  "--disable",
  "apps",
  "--disable",
  "plugins",
];

/** A guest Codex's environment, added to the VM's base HOME, PATH and LANG. */
export const guestCodexEnvironment = (threadId: ThreadId, vmId: VmId): Record<string, string> => ({
  [AGENT_THREAD_ENV]: threadId,
  ...vmGuestProxyEnv(threadId, vmId),
});
