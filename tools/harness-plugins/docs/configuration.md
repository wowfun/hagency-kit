# Configuration and directories

[Plugin guide](../README.md) | [Architecture](architecture.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Codex installation

For a local Codex marketplace, register the absolute path of the market root shown below as `[marketplaces.hagency-kit].source` in each profile's `$CODEX_HOME/config.toml` with `source_type = "local"`. Store the manifest at `.agents/plugins/marketplace.json` inside that root and resolve local plugin sources relative to the root. The plugin ID is `codex-extra-harness@hagency-kit`. Changing `XDG_DATA_HOME` later requires moving the market and updating its registration.

On Windows the [sidebar environment](mcp-tools.md#codex-host) defaults to Windows Local. Its last successful explicit choice is stored in `${PLUGIN_DATA}/sidebar-environment.json` on Windows. WSL targets come from `wsl.exe --list --quiet` and use the distribution's default Linux user. Selecting one can start the distribution independently of Desktop's Connections toggle. The Linux runtime needs Node.js, including installations managed by NVM, and access to the installed plugin. Install agents and configure custom ACP targets in that distribution.

Codex resolves `PLUGIN_ROOT` and `PLUGIN_DATA` from the installed portable manifest. Hook records use `workspaces/codex-<thread UUID>.json` under that data directory. The Codex terminal accepts `--data-dir` or `PLUGIN_DATA` for a plugin configuration override and otherwise uses global and workspace configuration. Codex view credentials use `<persistDir>/codex-ui-boot-secret.key`. Antigravity installation defaults in the table below apply only to that host.

## DeepSeek Harness installation

The DSH bundle (`dsh-extra-harness`) is installed in a DSH profile and targets DSH `0.3.0-rc.4` and compatible `^0.3.0-rc.4` releases. It uses the shared global configuration, daemon, retained sessions, and privacy tombstones. Host-scoped data such as the workspace registry and subagent routing stubs uses `$DSH_HOME/extra-harness/` (`~/.dsh/extra-harness/` by default). DSH main-chat context is projected from the live DSH session log on preview and send instead of being copied into plugin storage. DSH model tools are capped by the DSH session's effective permission and approval policy; the user handles extra-agent approvals in the Extra Harness UI. The optional DSH web RPC accepts only the local owner peer.

## Persistence and runtime directories

On WSL Windows drives, the workspace and additional directories use the spelling stored on disk. Parent listings are reused while directory identity and modification time are unchanged. For example, Desktop’s `/mnt/d/projects/psycheval` and the recorded `/mnt/d/Projects/psycheval` select one workspace when both refer to the same directory. Distinct case-sensitive directories remain separate, including on a mounted drive. Unavailable paths keep their original spelling.

Linux, macOS, WSL and Windows use the same XDG layout. Use absolute XDG paths, including a drive or UNC share on Windows. In the defaults below, `~` means `%USERPROFILE%` on Windows and `$HOME` elsewhere. Windows and WSL use separate profiles.

The daemon keeps runtime files in `<stateDir>` and persistent data in `<persistDir>`. An explicit `--state-dir` overrides both. All clients of the same daemon should use the same runtime and state locations. The single-writer lock protects the versioned endpoint and transcript store defined in [the daemon protocol](../../../packages/extra-core/src/daemon/protocol.ts).

| Content | Path | Default / platform behavior |
| --- | --- | --- |
| Global trusted configuration | `$XDG_CONFIG_HOME/hagency/harness-plugins.json` | `~/.config/hagency/harness-plugins.json` in the calling client's environment. Settings writes only to this file. |
| Local Codex marketplace root | `$XDG_DATA_HOME/hagency/codex/` | `~/.local/share/hagency/codex/` in each [Codex installation](#codex-installation) |
| Installed plugin bundle (`${PLUGIN_ROOT}`) | `~/.gemini/config/plugins/agy-extra-harness/` | Antigravity plugin installation directory (`plugin.json`, `hooks.json`, `mcp_config.json`, `scripts/mcp-entry.mjs`, `scripts/side-entry.mjs`) |
| DeepSeek Harness bundle | DSH profile package `dsh-extra-harness` | Installed through DSH's **Plugins** page; staged `scripts/host.mjs`, `scripts/client.js`, and `scripts/runtime/` |
| DeepSeek Harness host data | `$DSH_HOME/extra-harness/` | DSH host and terminal workspace registry, pins and routing stubs. Defaults to `~/.dsh/extra-harness/` |
| Plugin trusted configuration | `${PLUGIN_DATA}/config.json` | `~/.gemini/antigravity/plugin_data/agy-extra-harness/config.json` (auto-discovered by both MCP and `side-entry.mjs`) |
| Workspace registry | `${PLUGIN_DATA}/workspaces-registry.json` | Bounded (`<= 128` entries) explicit user workspace registrations and `hidden` flags (`Hide from list`) |
| Conversation workspace cache | `${PLUGIN_DATA}/workspaces/<conversationId>.json` | Recorded by `hook-stop.mjs` (`<= 128` recent conversations, `7 d` TTL) so `Extra Side Chat` inherits the main conversation's `cwd` and `transcriptPath` |
| Workspace untrusted overrides | `<workspace>/.agents/config/hagency/harness-plugins.json` | Regular files `<= 256 KiB` only; **all repository configs are untrusted and strictly narrowing-only** |
| Persistent store (`<persistDir>`) | `$XDG_STATE_HOME/hagency/extra-harness/` | `~/.local/state/hagency/extra-harness/`. WSL skips paths on mounted Windows drives and falls back to `<stateDir>` if the home directory is also on a mounted drive. |
| Daemon runtime (`<stateDir>`) | `$XDG_RUNTIME_DIR/hagency-extra-harness/` | Windows falls back to `%TEMP%\hagency-extra-harness-<user>\`. POSIX falls back to `/tmp/hagency-extra-harness-<uid>/`. WSL skips mounted Windows drives and checks a private, user-owned `/run/user/<uid>/` before `/tmp`. |
| Daemon IPC | `<stateDir>/daemon-v2.sock` on POSIX, `\\.\pipe\hagency-extra-harness-<id>-v2` on Windows | Both directories use owner checks and mode `0700` on POSIX or private ACLs via `icacls` on Windows. |
| Daemon lock & log | `<stateDir>/daemon-v2.{lock,startup.log}` | Single-writer PID/token lock + async bounded `64 KiB` rolling tail log |
| Process-group crash ledger | `<stateDir>/pids-v2/*.json` | Scoped per `DAEMON_PROTOCOL_VERSION` on POSIX/WSL (Windows uses kernel Job Objects) |
| Retained session transcripts | `<persistDir>/transcripts-s2/<sessionId>/{session.json,log.jsonl}` | Materialized or native-bound sessions only (`0`-turn unbound sessions are not persisted). Bounded to `<= 64` closed sessions, `<= 64` turns/session (with offset-indexed `segments`, `isClosing`, and `timingProvenance`), `<= 16 MiB` UTF-8/turn output, `<= 512` events/session, `7 d` TTL |
| Native privacy tombstones | `<persistDir>/native-privacy-tombstones-s1.jsonl` | Append-only NDJSON journal of durable tombstones (`deleted_by_user`, `evicted_retained`, `delivery_uncertain`, `<= 16,384` entries + `saturatedTargets` fail-closed set, auto-compacted) flushed synchronously before any `session.json` removal |
| View boot HMAC secret | `<persistDir>/ui-boot-secret.key` | User-private (`0600`) 256-bit HMAC-SHA256 key signing `<meta name="extra-view-boot">` view-class tokens across MCP server restarts |
| Subagent UI routing stubs | `<pluginDataDir \|\| stateDir>/sessions/session-<uuid>.extra-agent` | Emitted **only** for `role === "subagent"` (`0600`, `<= 256 B`, deleted on eviction or when `retainTranscripts: false`) |

## Two-tier configuration (`global` & `subagent`) and trusted permission ceiling

`loadHarnessPluginConfig()` merges three file layers (`globalLayer`, `pluginLayer`, and untrusted `workspaceLayer`), cached by `size:mtimeMs`.

### 1. Server-enforced tier (`global` vs `subagent`) and non-empty override inheritance

- The daemon enforces the configuration tier from the operation or existing session `role`: **`side_chat` -> `"global"`**, **`subagent` -> `"subagent"`**.
- Top-level keys (`defaultAgent`, `defaultPermissionTier`, `codex.{defaultModel,defaultEffort}`, `acp.{defaultTarget,targetDefaults}`) define the **`global`** tier.
- Optional `subagent` keys (`subagent.{defaultAgent,defaultPermissionTier,codex,acp}`) define **`subagent`** overrides: any non-empty field in `subagent` overrides the same-named `global` field, while unset fields inherit from `global`:
  - `effective("subagent").defaultAgent = subagent.defaultAgent ?? subagent.acp.defaultTarget ?? global.defaultAgent ?? global.acp.defaultTarget`
  - `effective("subagent").defaultPermissionTier(A) = subagent.acp.targetDefaults[A].defaultPermissionTier ?? subagent.defaultPermissionTier ?? global.acp.targetDefaults[A].defaultPermissionTier ?? global.defaultPermissionTier`
  - `effective("subagent").codex.{defaultModel, defaultEffort} = subagent.codex.{...} ?? global.codex.{...}`
  - `effective("subagent").acp.targetDefaults[A].{defaultModel, defaultEffort} = subagent.acp.targetDefaults[A].{...} ?? global.acp.targetDefaults[A].{...}`
- Direct-chat composer controls (**Agent**, **Model / Effort**, and **Permissions**) across **Extra Side Chat** and **Extra Harness** are the live editor for the **`global`** tier in **`globalLayer`**, persisting user selections immediately so subsequent new sessions retain them. The Settings dialog (`General` + `Agent` tabs) edits **`globalLayer`** without duplicating `Global` controls: `General` exposes the global config file, and `Agent` configures `Subagent` non-empty overrides (with per-field `Reset` to inherit from `global` and read-only workspace-narrowed indicators) alongside runtime and transcript-retention options.

### 2. Unknown workspace target rejection and permission ceiling truth table

- Untrusted `workspaceLayer` files cannot declare `acp.targets`, `codex.command(s)`, `codex.windowsSandbox`, or `env`. If `workspaceLayer` specifies a `defaultAgent` that is neither `"codex"`, a built-in ACP preset (`agy`, `dsh`, `opencode`, `codex-acp`, `gemini`), nor declared in trusted `globalLayer`/`pluginLayer` `acp.targets`, it is ignored with a stderr diagnostic and falls back to `trustedAgentId`.
- Let `trustedAgentId` be the default agent resolved for the tier (`"global"` or `"subagent"`) from **trusted layers only**, and let `trustedTier(A)` be the default tier resolved for agent `A` in that tier from **trusted layers only** (target/tier default -> `"workspace-write"`):

| Precedence (first matching row wins) | Effective `permissionTier` | `tierProvenance` |
| --- | --- | --- |
| 1. `reviewLocked === true` or `intent === "review"` | **`"read-only"`** (immutable across all UI and CLI mutations) | `"review-enforced"` |
| 2. Explicit turn / draft choice `explicit.permissionTier` | `explicit.permissionTier` | `"explicit"` |
| 3. Agent selected by `workspaceLayer` (`targetProvenance === "workspace"`) | **`minPermissionTier(trustedTier(trustedAgentId), trustedTier(selectedAgent), workspaceTier ?? "full-access")`** | `"workspace"` or trusted source |
| 4. Agent selected by trusted layer / explicit override | **`minPermissionTier(trustedTier(selectedAgent), workspaceTier ?? "full-access")`** | `"workspace"` (if narrowed) or trusted source |

## Configuration schema

```json
{
  "defaultAgent": "dsh",
  "defaultPermissionTier": "full-access",
  "retainTranscripts": true,
  "sessionIdleTtlMs": 1800000,
  "daemonIdleTtlMs": 600000,
  "maxActiveSessions": 16,
  "subagent": {
    "defaultAgent": "codex",
    "defaultPermissionTier": "workspace-write",
    "codex": {
      "defaultModel": "gpt-5-codex",
      "defaultEffort": "medium"
    }
  },
  "acp": {
    "runtime": "auto",
    "targetDefaults": {
      "dsh": {
        "defaultModel": "[\"deepseek-official\",\"deepseek-chat\"]",
        "defaultEffort": "high"
      }
    },
    "targets": {
      "my-custom-acp": {
        "command": "/usr/local/bin/custom-acp",
        "args": ["--stdio"],
        "enforcesReadOnly": true,
        "description": "Custom internal ACP harness"
      }
    }
  },
  "codex": {
    "runtime": "auto",
    "defaultModel": "gpt-5-codex",
    "defaultEffort": "high",
    "windowsSandbox": "auto",
    "suppressNotify": true,
    "commands": {},
    "env": {}
  }
}
```

### Permission tiers and runtime selection

| Tier | Rank | Intended use | Enforcement summary |
| --- | --- | --- | --- |
| `read-only` | `0` | `/plan`, reviews (`intent="review"`), research | Codex `readOnly` sandbox (`networkAccess: false`); ACP native `plan`/`read-only` isolation + verified in-workspace `read` containment only. |
| `workspace-write` | `1` | Standard coding with command approval | Verified reads and writes inside `cwd` + `additionalDirectories` allowed; shell commands and out-of-workspace operations escalate to `requires_action`. |
| `auto-review` | `2` | Autonomous workspace coding | Codex native Guardian (`approvalsReviewer: "auto_review"`); ACP `accept-edits` / `auto` / `agent` modes with workspace path containment. |
| `full-access` | `3` | Explicitly opted-in sandboxes | Codex `dangerFullAccess` + granular `approvalPolicy`; ACP auto-allows single-option `allow_once` permissions while preserving Chooser Guard prompts. |

`runtime` accepts `"auto"` *(default: prefers host OS, falling back on WSL to current-user Windows binaries with `WSLENV` bridging)*, `"native"`, `"wsl"`, or `"windows"`.
