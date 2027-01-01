# Secrets

Keep credentials in 1Password instead of storing raw values in T3 Code. Agents ask for credentials in a private card instead of the chat.

> Note: **Settings → Secrets** is a preview and off by default. To show it, start the server with `T3CODE_FEATURE_FLAGS=secret_providers` (for a background service, in [`service.env`](./background-service.md#configure-the-service-environment)). Cards from agents work without it.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval. The [Flatpak](./flatpak.md) doesn't include `op`.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If 1Password is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- Removing a secret provider clears fields referencing it in T3 Code without touching 1Password.

## When an agent asks for a secret

An agent in a VM thread can ask for a credential for one host. You answer in a card in the thread (web, desktop, and mobile), and the value never appears in the conversation. T3 Code [adds it to requests outside the VM](./vm-threads.md#when-an-agent-asks-for-a-credential), so the VM sees it only if that host sends it back in the text of an answer.
