# Managed policy

A managed policy lets an administrator set defaults, lock settings, and restrict capabilities (such as maximum permission mode, allowed providers, or remote access) for every user of a Linux server. The server enforces the policy for all connected clients (desktop, web, and mobile). The desktop app's own server [ignores it](#where-the-policy-goes).

## Roll out a policy

1. Author a JSON policy (see [Write a policy](#write-a-policy)). Do **not** include secrets—all local users can read the policy.
2. Validate it: `t3 policy check policy.json`.
3. Put it at [`/etc/t3code/policy.json`](#where-the-policy-goes).
4. Restart T3 Code on the machine (policies load at startup only).
5. Verify with `t3 policy show`.

## Write a policy

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/t3",
  "settings": {
    "defaultRuntimeMode": { "value": "approval-required", "locked": false },
    "allowNonEssentialConnections": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "webhookTasks": false
  }
}
```

`schemaVersion` and `organization` are required. Locked controls display your organization name and optional `supportUrl` in Settings.

## Where the policy goes

The policy file is `/etc/t3code/policy.json`. Only administrators may be able to write to it.

- **Linux Flatpak**: The [Flatpak desktop app](./flatpak.md) ignores the policy, because its sandbox can't read the computer's `/etc`. None of the policy's settings and limits apply there.

## Host the policy remotely

Deploy a pointer once, then change the policy by replacing one file on a web server:

1. Create a signing key: `openssl genpkey -algorithm ed25519 -out key.pem`, then `openssl pkey -in key.pem -pubout`. Keep `key.pem` private.
2. Sign the policy and publish the result at an `https` URL that needs no sign-in and does not redirect: `t3 policy sign policy.json --key key.pem --url https://it.example.com/t3.jwt > t3.jwt`.
3. Deploy this pointer as the policy file. It cannot hold `settings` or `limits` of its own. `t3 policy check` on the pointer confirms that the published policy works.

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "remote": {
    "url": "https://it.example.com/t3.jwt",
    "publicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"]
  }
}
```

T3 Code downloads the policy every time it starts. If it cannot download or use it, it applies the last copy that worked. With no such copy, it **refuses to start**, so make sure each machine can reach the URL the first time.

To start without restrictions in that case instead, add `"required": false` to `remote`. Do not use this when the policy is a security control: the saved copy is in the user's home folder, so a user who deletes it and blocks the URL gets around the policy.

On a Linux server, a policy hosted this way always keeps [encrypted remote access](./remote-access-encrypted.md), pairing, webhooks and updates of the gateway off, even when the hosted policy allows them. To allow any of them, install the whole policy on the machine instead.

T3 Code also accepts any earlier policy you signed for the same URL. To retire one, sign with a new key and remove the old key from the pointer.

To change the signing key, deploy both public keys in `publicKeys`, publish a policy signed with the new key, then remove the old one. Versions without remote policy support refuse to start with a pointer, so update T3 Code first.

## Check what the server loaded

Run `t3 policy show` as the user running T3 Code to inspect the installed policy, fingerprint, and whether the running server has loaded it. After any policy change or removal, run `t3 service restart`; until then the old policy applies, also to remote access. Removing a policy restores the user's own saved settings.

> Note: T3 Code **refuses to start** if a policy is unreadable, invalid, or uses unknown keys from a newer version. Always validate with `t3 policy check` and upgrade T3 Code before deploying newer keys.

## Settings

Run `t3 policy settings` to list every manageable path from `settings.json` and its default.

- `"locked": false` sets a default (users can override).
- `"locked": true` enforces the value across Settings and project overrides.

Key constraints:

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).
- A locked object also locks the fields you leave out, at their defaults. This includes fields a later version adds.

## Limits

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["local-browser", "remote"],
    "webhookTasks": false,
    "previewTunnel": false,
    "providers": {
      "allowedDrivers": ["claudeAgent", "codex"],
      "instances": {
        "claudeAgent": {
          "locked": true,
          "binaryPath": "/opt/claude/bin/claude"
        }
      }
    },
    "updates": { "mode": "auto", "feedUrl": "https://updates.example.com/t3code/" }
  }
}
```

### Permission modes

`maxRuntimeMode` caps all threads (`approval-required`, `auto-accept-edits`, `auto`, or `full-access`). Threads above the cap cannot run until lowered.

When `maxRuntimeMode` is set, users cannot modify provider launch settings (`binaryPath`, `launchArgs`, config home, or env vars)—pin required values (including absolute `binaryPath`s so user `PATH` entries can't shadow them) in `providers.instances`. Leave `acpRegistry` out of `allowedDrivers` to turn off OpenCode.

### Clients

`clients` allows any subset of `desktop`, `local-browser`, and `remote` (always include `local-browser`: without it the server doesn't start). `desktop` changes nothing on a Linux server.

- Omitting `remote` turns off pairing and [encrypted remote access](./remote-access-encrypted.md), the only way to connect to the server.
- Older policies may still set `"connect"`. It is accepted and has no effect.

### Other capabilities

- `webhookTasks: false`: Disables scheduled-task and workflow webhooks. The gateway closes its webhook listener and refuses to turn it on.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Accepted for older policies. F10 Code never runs `worktreeLayout` commands.
- `linkedEnvironments: false`: Changes nothing for now, because F10 Code [can't link machines yet](remote-access.md#link-another-environment). Set it to keep links off if that changes. Policies that lock the older `linkedEnvironmentsEnabled` setting to `false` keep working and mean the same.
- `mcpGateway: false`: Leaves [MCP](tools.md) sign-in to the agents, and starts T3 Code's command servers with every Claude session. Policies that lock the older `mcpGatewayEnabled` setting to `false` keep working and mean the same.
- `telemetry: false`: Accepted for older policies. F10 Code sends no [usage data](./telemetry.md).

### Providers

- `providers.allowedDrivers`: Whitelist of driver IDs (`claudeAgent`, `codex`, and `acpRegistry` for OpenCode).
- `providers.instances`: Sets or locks (`"locked": true`) fields across all instances of a driver (`environment`, `binaryPath`, `launchArgs`). Agents run in VMs, which use these only to choose the login, the folder your agent config is copied from and, for Claude, its version; the rest reaches only what runs on the server itself, such as status checks. Locking `codex` (or using `maxRuntimeMode`) disables ChatGPT-managed Codex.

### Updates

- `mode`: `"auto"` or `"off"` (when updates are managed externally).
- `feedUrl`: Custom update mirror matching GitHub Release layout (`latest*.yml` and installers at root; `SHA256SUMS` and every file it lists under `v<version>/`).
- `allowNightly: false`: Disables the nightly channel. Both channels share their builds, so a version can be installed once `latest*.yml` in the update feed has reached it.

## What a policy does not cover

- **Provider CLIs**: Claude Code's own managed settings on the computer don't apply in VM threads. Codex signed in to a workspace that manages its settings can't run threads.
- **Local admins / port forwarding**: Administrators can modify policies or T3 Code binaries, and users can still port-forward loopback sockets with external tools. Use OS/MDM controls for binary integrity and network isolation.
