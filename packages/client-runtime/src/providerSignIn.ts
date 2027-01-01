import type { ProviderAuthMethod, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { type M, mSource, type Msg, msg } from "gt-i18n";

import { getProviderClient } from "./providerClients.ts";
import {
  isProviderCheckPending,
  isProviderSnapshotHealthy,
} from "./state/providerInstanceDisplay.ts";

export const isProviderSignInActive = (
  auth: Pick<ProviderAuthState, "phase"> | null | undefined,
): boolean =>
  auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";

/** Some agents can't say whether they are signed in, so a sign-in that just worked counts too. */
export const isProviderSignedIn = (
  provider: Pick<ServerProvider, "auth">,
  auth: Pick<ProviderAuthState, "phase"> | null | undefined,
): boolean =>
  provider.auth.status === "authenticated" ||
  (provider.auth.status === "unknown" && auth?.phase === "succeeded");

/** The name of the instance, and of the program it runs, which an ACP agent only has once. */
export function providerNames(provider: Pick<ServerProvider, "driver" | "displayName">): {
  readonly name: string;
  readonly program: string;
} {
  const label = getProviderClient(provider.driver)?.label ?? String(provider.driver);
  const name = provider.displayName ?? label;
  return { name, program: provider.driver === "acpRegistry" ? name : label };
}

/** An ACP agent lists its sign-in methods only once it was asked. */
export const isDiscoveringSignInMethods = (
  provider: Pick<ServerProvider, "driver" | "auth">,
  auth: Pick<ProviderAuthState, "phase" | "methods"> | null,
): boolean =>
  provider.driver === "acpRegistry" &&
  auth?.methods === undefined &&
  !isProviderSignInActive(auth) &&
  !isProviderSignedIn(provider, auth);

/** Whether T3 Code has no way to sign this provider in, so that takes the provider's own tools. */
export const signsInOutsideApp = (
  provider: Pick<ServerProvider, "driver" | "auth" | "setup">,
  auth: Pick<ProviderAuthState, "phase" | "methods"> | null,
): boolean =>
  !isProviderSignInActive(auth) &&
  !isProviderSignedIn(provider, auth) &&
  (provider.setup?.canAuthenticate === false ||
    (provider.driver === "acpRegistry" && auth?.methods?.length === 0));

/**
 * Whether a provider's page has anything to say or do about its account. Not for an agent that
 * works and that T3 Code can't sign in, such as a local one without accounts, or that can't run here.
 */
export const providerAccountHasContent = (
  provider: ServerProvider,
  auth: Pick<ProviderAuthState, "phase" | "methods"> | null,
): boolean =>
  isProviderAvailable(provider) &&
  ((!signsInOutsideApp(provider, auth) && !isDiscoveringSignInMethods(provider, auth)) ||
    (provider.enabled &&
      (provider.auth.status === "unauthenticated" || !isProviderSnapshotHealthy(provider))));

/** An Antigravity that runs on an API key or Agent Platform connects instead of signing in. */
export const providerUsesCredentials = ({
  driver,
  auth,
}: Pick<ServerProvider, "driver" | "auth">): boolean =>
  driver === "antigravity" && (auth.type === "gemini-api-key" || auth.type === "agent-platform");

/** Whether a sign-out has something to do, which an agent can have that nobody could ask. */
export const canSignOutOfProvider = (
  provider: Pick<ServerProvider, "driver" | "auth" | "setup">,
  auth: Pick<ProviderAuthState, "phase"> | null | undefined,
): boolean =>
  !isProviderSignInActive(auth) &&
  (provider.driver === "acpRegistry"
    ? provider.auth.canLogout === true
    : isProviderSignedIn(provider, auth) &&
      (provider.auth.canLogout ?? provider.setup?.canAuthenticate) === true);

/** Whether T3 Code keeps an agent's sign-ins itself, several side by side for one instance. */
export const keepsAgentSignIns = ({
  driver,
  setup,
}: Pick<ServerProvider, "driver" | "setup">): boolean =>
  driver === "acpRegistry" && setup?.canAuthenticate === true;

/** What a phone's menu of sign-in methods says below it, as not every menu shows their descriptions. */
export const signInMethodsNote = (
  methods: ReadonlyArray<Pick<ProviderAuthMethod, "id">>,
): string | null =>
  ["chatgpt", "openai-key"].every((id) => methods.some((method) => method.id === id))
    ? msg("ChatGPT and an OpenAI API key replace each other. The one you add last is used.")
    : null;

/** What an account row says while no sign-in runs. */
export function providerAccountStatus(
  provider: ServerProvider,
  auth: Pick<ProviderAuthState, "phase" | "methods"> | null,
  {
    discovering,
    checking = false,
    environment = null,
  }: {
    /** `isDiscoveringSignInMethods`, unless asking for them failed. */
    readonly discovering: boolean;
    /** Something else is known to be under way, such as a check after an install. */
    readonly checking?: boolean;
    /** Names where the sign-in goes. Left out where the page can only mean one environment. */
    readonly environment?: string | null;
  },
  resolve: M = mSource,
): string {
  const { name, program } = providerNames(provider);
  if (isProviderSignedIn(provider, auth)) {
    return keepsAgentSignIns(provider) && provider.auth.label !== undefined
      ? resolve(msg`Signed in with ${{ accounts: provider.auth.label }}.`)
      : resolve(msg("Signed in."));
  }
  if (keepsAgentSignIns(provider) && provider.auth.status === "unknown") {
    if (provider.auth.canLogout === true) {
      return resolve(
        provider.enabled
          ? msg(
              "T3 Code can't tell whether you're signed in. Refresh the provider status to look again, or sign out to delete a sign-in that may be there.",
            )
          : msg(
              "T3 Code can't tell whether you're signed in. Turn the provider on and refresh its status to look again, or sign out to delete a sign-in that may be there.",
            ),
      );
    }
    if (provider.enabled) {
      return resolve(msg("Not signed in. The free models work without an account."));
    }
  }
  if (!provider.enabled) return resolve(msg`Turn on ${{ provider: name }} to sign in.`);
  if (checking || isProviderCheckPending(provider)) {
    return resolve(msg`Checking ${{ provider: name }}…`);
  }
  if (discovering) return resolve(msg("Checking how to sign in…"));
  if (signsInOutsideApp(provider, auth)) {
    return resolve(
      provider.auth.status === "unauthenticated"
        ? msg`Sign in to ${{ provider: name }} outside T3 Code.`
        : msg`If ${{ provider: name }} needs an account, sign in outside T3 Code.`,
    );
  }
  if (!provider.installed) return resolve(msg`Install ${{ provider: program }} to sign in.`);
  if (provider.auth.status === "unknown") {
    return resolve(msg("T3 Code can't tell whether you're signed in."));
  }
  if (providerUsesCredentials(provider)) return resolve(msg("Not connected."));
  return resolve(
    environment === null
      ? msg("Sign in to use it here.")
      : msg`Sign in to use it on ${{ environment }}.`,
  );
}

/** What else signing out does: it reaches a login shared with the provider's CLI, or deletes a saved token. */
export const providerSignOutNote = (
  provider: Pick<ServerProvider, "driver" | "auth" | "setup">,
  environment: string,
): Msg | string | null =>
  provider.auth.type === "oauthToken"
    ? msg("This deletes the saved token.")
    : provider.driver === "githubCopilot"
      ? msg`This also signs out Copilot in the terminal and every other GitHub Copilot provider that uses this login on ${{ environment }}.`
      : keepsAgentSignIns(provider)
        ? provider.auth.label === undefined
          ? msg("This deletes every sign-in and API key of this provider.")
          : msg`This deletes every sign-in and API key of this provider: ${{ accounts: provider.auth.label }}.`
        : null;

/** What is left to do after a sign-out that the accounts' companies aren't told of. */
export const providerSignedOutNote = (
  provider: Pick<ServerProvider, "driver" | "setup">,
): Msg | string | null =>
  keepsAgentSignIns(provider)
    ? msg(
        "The sign-in is deleted from your computer, but the company that gave it doesn't know. To end it there too, remove it in your account with that company.",
      )
    : null;

/**
 * Why an account the provider borrows from another program can't be signed out. T3 Code ignores
 * inherited GitHub tokens and an instance's own token can't sign in here, so a login that isn't
 * Copilot's to remove is the GitHub CLI's.
 */
export const providerSignOutBlocked = ({
  driver,
  auth,
  setup,
}: Pick<ServerProvider, "driver" | "auth" | "setup">): string | null =>
  driver === "githubCopilot" &&
  auth.status === "authenticated" &&
  auth.canLogout === false &&
  setup?.canAuthenticate !== false
    ? msg(
        "Copilot is using your GitHub CLI login, so you can't sign out here. Use Switch account to give Copilot its own login.",
      )
    : null;

/** Asks before a provider keeps a login unencrypted, on a computer without a keychain. */
export const plaintextStorageQuestion = (provider: string, environment: string): Msg | string =>
  msg`${{ provider }} found no system keychain on ${{ environment }}. It can save your sign-in in a file there without encryption. Anyone who can read your files could use it.`;
