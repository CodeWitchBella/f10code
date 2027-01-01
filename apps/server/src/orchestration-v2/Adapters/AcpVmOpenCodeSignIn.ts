/**
 * The accounts that OpenCode can be signed in to from T3 Code. OpenCode has more: what is missing here
 * is so on purpose, see "Login VMs" in `docs/internals/18_vm-threads.md` before adding one.
 */
import type { ProviderAuthMethod } from "@t3tools/contracts/providerSetup";

import { openCodeCommand } from "./AcpVmOpenCode.ts";

interface SignInMethod extends Pick<ProviderAuthMethod, "id" | "name" | "description"> {
  /** OpenCode's name for it, as `auth list` says it. */
  readonly integration: string;
  readonly method: string;
  readonly answers?: ReadonlyArray<string>;
  readonly hosts: ReadonlyArray<string>;
}

const apiKey = (
  integration: string,
  name: string,
  host: string,
  description: string | null = null,
): SignInMethod => ({
  id: `${integration}-key`,
  name: `${name} API key`,
  description,
  integration,
  method: "key",
  hosts: [host],
});

// The hosts are those in OpenCode's `packages/core/src/plugin/provider/<integration>.ts` and, for
// the keys, in its copy of models.dev or the provider's package.
export const OPENCODE_SIGN_INS: ReadonlyArray<SignInMethod> = [
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    description: "Shows a code to enter at github.com.",
    integration: "github-copilot",
    method: "device",
    answers: ["deploymentType=github.com"],
    // An account can have a host of its own below the last one.
    hosts: ["github.com", "api.github.com", "*.githubcopilot.com"],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    description: "Shows a code to enter at openai.com. Used in place of an OpenAI API key.",
    integration: "openai",
    method: "chatgpt-headless",
    hosts: ["auth.openai.com", "chatgpt.com"],
  },
  apiKey(
    "openai",
    "OpenAI",
    "api.openai.com",
    "Used in place of ChatGPT, and billed by what you use.",
  ),
  apiKey("anthropic", "Anthropic", "api.anthropic.com"),
  apiKey("google", "Google Gemini", "generativelanguage.googleapis.com"),
  apiKey("xai", "xAI", "api.x.ai"),
  apiKey("openrouter", "OpenRouter", "openrouter.ai"),
];

export const OPENCODE_SIGN_IN_HOSTS = [...new Set(OPENCODE_SIGN_INS.flatMap(({ hosts }) => hosts))];

/** The entry here for an account of OpenCode's, whose `auth list` tells a key from a sign-in. */
export const openCodeAccountOf = (integration: string, method: string | undefined) => {
  const found = OPENCODE_SIGN_INS.find(
    (signIn) =>
      signIn.integration === integration && (signIn.method === "key") === (method === "key"),
  );
  return found === undefined ? undefined : { id: found.id, name: found.name };
};

/** Where the models are that need no account. */
export const OPENCODE_FREE_HOST = "opencode.ai";

export const openCodeSignInCommand = ({ integration, method, answers = [] }: SignInMethod) =>
  openCodeCommand(
    "auth",
    "login",
    integration,
    "--standalone",
    "--method",
    method,
    ...answers.flatMap((answer) => ["--answer", answer]),
  );

/** Prints what OpenCode is signed in to, without any secret. */
export const OPENCODE_SIGNED_IN = openCodeCommand(
  "auth",
  "list",
  "--format",
  "json",
  "--standalone",
);
