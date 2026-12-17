# Configuration and directories

[Plugin guide](../README.md) | [Architecture](architecture.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Persistence and runtime directories

Configuration follows XDG conventions across Linux, macOS, WSL, and Windows. `agy-extra-harness` uses a clean-slate `hagency-extra-harness` / `extra-harness` directory namespace with zero migration shims. Daemon IPC endpoints live in OS-native runtime directories (never on WSL `/mnt/*` DrvFs), while single-writer `daemon-v2.lock` owns both the versioned endpoint (`DAEMON_PROTOCOL_VERSION = 2`) and `transcripts-s2` (`DAEMON_STORE_SCHEMA_VERSION = 2`, defined in [`packages/core/src/daemon/protocol.ts`](../packages/core/src/daemon/protocol.ts)):

| Content | Path | Default / platform behavior |
| --- | --- | --- |
| Global trusted configuration | `$XDG_CONFIG_HOME/hagency/harness-plugins.json` | `~/.config/hagency/harness-plugins.json` resolved from the calling client's `XDG_CONFIG_HOME` / `HOME` (`USERPROFILE` on Windows); sole write target of the Settings UI |
| Installed plugin bundle (`${PLUGIN_ROOT}`) | `~/.gemini/config/plugins/agy-extra-harness/` | Antigravity plugin installation directory (`plugin.json`, `hooks.json`, `mcp_config.json`, `scripts/mcp-entry.mjs`, `scripts/side-entry.mjs`) |
| Plugin trusted configuration | `${PLUGIN_DATA}/config.json` | `~/.gemini/antigravity/plugin_data/agy-extra-harness/config.json` (auto-discovered by both MCP and `side-entry.mjs`) |
| Workspace registry | `${PLUGIN_DATA}/workspaces-registry.json` | Bounded (`<= 128` entries) explicit user workspace registrations and `hidden` flags (`Hide from list`) |
| Conversation workspace cache | `${PLUGIN_DATA}/workspaces/<conversationId>.json` | Recorded by `hook-stop.mjs` (`<= 128` recent conversations, `7 d` TTL) so `Extra Side Chat` inherits the main conversation's `cwd` and `transcriptPath` |
| Workspace untrusted overrides | `<workspace>/.agents/config/hagency/harness-plugins.json` | Regular files `<= 256 KiB` only; **all repository configs are untrusted and strictly narrowing-only** |
| POSIX / WSL daemon IPC dir | `$XDG_RUNTIME_DIR/hagency-extra-harness/` | `/tmp/hagency-extra-harness-<uid>/` (`0700`, UID-verified; skips `/mnt/*`) |
| POSIX / WSL persistent store dir | `$XDG_STATE_HOME/hagency/extra-harness/` | `~/.local/state/hagency/extra-harness/` (`0700`, UID-verified; falls back to `<stateDir>` if under `/mnt/*`) |
| Windows daemon state & pipe | `%LOCALAPPDATA%\hagency\extra-harness\` (fallback `%TEMP%\hagency-extra-harness-<user>\`) | User-only NTFS ACL (`icacls`) + versioned named pipe `\\.\pipe\hagency-extra-harness-<id>-v2` |
| Daemon socket, lock & log | `<stateDir>/daemon-v2.{sock,lock,startup.log}` | Single-writer PID/token lock + async bounded `64 KiB` rolling tail log |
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
