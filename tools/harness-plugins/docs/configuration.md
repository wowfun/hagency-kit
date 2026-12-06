# Configuration and directories

[Plugin guide](../README.md) | [Architecture](architecture.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Persistence and runtime directories

Configuration follows XDG conventions across Linux, macOS, WSL, and Windows, while daemon IPC endpoints live in fast OS-native runtime directories (never on WSL `/mnt/*` DrvFs where `AF_UNIX` sockets are unsupported) and persistent session/panel stores live in user-private state directories keyed by `DAEMON_STORE_SCHEMA_VERSION` (`<s>`, currently `s1`) decoupled from `DAEMON_PROTOCOL_VERSION` (`<v>`, currently `v10`, authoritatively defined in [`packages/core/src/daemon/protocol.ts`](../packages/core/src/daemon/protocol.ts)):

| Content | Path | Default / platform behavior |
| --- | --- | --- |
| Global trusted configuration | `$XDG_CONFIG_HOME/hagency/harness-plugins.json` | `~/.config/hagency/harness-plugins.json` resolved from the **calling client's** `XDG_CONFIG_HOME` / `HOME` (`USERPROFILE` on Windows) |
| Plugin trusted configuration | `${PLUGIN_DATA}/config.json` | `~/.gemini/antigravity/plugin_data/<plugin-name>/config.json` in Antigravity |
| Workspace untrusted overrides | `<workspace>/.agents/config/hagency/harness-plugins.json` | Regular files `<= 256 KiB` only; **narrowing-only** |
| Retired legacy paths (hold) | `$XDG_CONFIG_HOME/hagency/subagents.json`, `<workspace>/.agents/subagents.json` | If present while the corresponding `harness-plugins.json` file is absent, configuration loading fails closed with `LegacyConfigHoldError` naming exact source and destination paths so restrictive ceilings or pinned binaries are never silently lost |
| POSIX / WSL daemon IPC dir | `$XDG_RUNTIME_DIR/hagency-subagent/` | `/tmp/hagency-subagent-<uid>/` (`0700`, UID-verified; skips `/mnt/*`) |
| POSIX / WSL persistent store dir | `$XDG_STATE_HOME/hagency/subagent-state/` | `~/.local/state/hagency/subagent-state/` (`0700`, UID-verified; falls back to `<stateDir>` if under `/mnt/*`, surviving WSL shutdowns and `DAEMON_PROTOCOL_VERSION` upgrades) |
| Windows daemon state & pipe | `%LOCALAPPDATA%\hagency\subagent-state\` (fallback `%TEMP%\hagency-subagent-<user>\`) | User-only NTFS ACL (`icacls`, applied once on the state root and inherited by child directories) + versioned named pipe `\\.\pipe\hagency-subagent-<id>-v<v>` |
| Daemon socket, lock & log | `<stateDir>/daemon-v<v>.{sock,lock,startup.log}` | Ownership-token lock + async bounded `64 KiB` rolling tail log (`<= 16 KiB` per entry) |
| Process-group crash ledger | `<stateDir>/pids-v<v>/*.json` | Scoped per `DAEMON_PROTOCOL_VERSION` on POSIX/WSL (Windows uses kernel Job Objects) |
| Retained turn transcripts | `<persistDir>/transcripts-s<s>/<sessionId>/` | Enabled when effective `retainTranscripts` is `true` (default): owner-bound per-turn `meta.json` + immutable `output.txt` (`<= 2 MiB` UTF-8/turn) + compact `events.ndjson` (`<= 512 KiB` UTF-8/session); bounded per session (`<= 64` turns / `<= 16 MiB`) and globally (`<= 64` closed sessions, `<= 64 MiB` total, `7 d` TTL enforced on read and reap). When `retainTranscripts` is `false`, disk artifacts and routing stubs are removed on `finalizeClose`, while any undelivered final turn output remains buffered in memory until its first MCP read (up to `sessionIdleTtlMs`) |
| Panel stores & UI routing stubs | `<persistDir>/{conversation-defaults-s<s>,catalog-cache-s<s>}.json`, `<pluginDataDir \|\| stateDir>/sessions/session-<uuid>.<driver>-subagent` | Conversation overrides (`LRU 256`, `7 d` TTL), caller-partitioned non-secret model catalogs (`LRU 64`, `<= 1 MiB`), and `<= 256 B` UUID routing stubs (deleted automatically when a session is unretained or evicted) |

## Security merge and six-layer choice precedence

`loadSubagentConfig()` merges configuration layers in strict trust order (cached by file `size:mtimeMs`):

1. **Global trusted config** (`~/.config/hagency/harness-plugins.json`) — resolved per RPC from the **caller's** `XDG_CONFIG_HOME` / `HOME` (`USERPROFILE` on Windows); owns `maxPermissionTier` (built-in default `"workspace-write"`), `defaultPermissionTier` (default `"workspace-write"`), `retainTranscripts`, global target/model/effort/runtime defaults, custom ACP target commands, and Codex binary/sandbox/env settings. Daemon-wide process pool settings (`daemonIdleTtlMs`, `maxActiveSessions`) are read once at daemon startup.
2. **Plugin trusted config** (`${PLUGIN_DATA}/config.json`) — overrides per-plugin defaults, narrowing `maxPermissionTier`, and target/command maps.
3. **Workspace untrusted config** (`<workspace>/.agents/config/hagency/harness-plugins.json`) — treated as **untrusted repository input**:
   - Must be a regular file `<= 256 KiB` (oversized or non-regular files are ignored).
   - May **only narrow** `defaultPermissionTier` and `maxPermissionTier` (`minPermissionTier(trusted, workspace)` — a repository file can never raise a `read-only` trusted default to `workspace-write` or widen `maxPermissionTier`).
   - May select `acp.runtime`, `acp.defaultTarget`, `acp.targetDefaults.<id>.{defaultModel, defaultEffort}`, `codex.runtime`, `codex.defaultModel`, and `codex.defaultEffort` from already-trusted presets/profiles, but **cannot** define `acp.targets`, `codex.command(s)`, `codex.windowsSandbox`, or `env` maps.

### Effective session choice resolution

For every `run` and `send` call, `resolveEffectiveSessionChoices()` computes:

1. **Governing ceiling**: `effectiveMaxTier` starts from `global.maxPermissionTier` when explicitly configured (or `plugin.maxPermissionTier ?? "workspace-write"` when no global ceiling is set), and is narrowed by `plugin.maxPermissionTier` and `workspace.maxPermissionTier`. Neither `${PLUGIN_DATA}/config.json` nor workspace config can raise `effectiveMaxTier` above an explicit global ceiling.
2. **Trusted default**: `trustedDefaultTier = minPermissionTier(targetDefaults?.defaultPermissionTier ?? plugin.defaultPermissionTier ?? global.defaultPermissionTier ?? "workspace-write", effectiveMaxTier)`.
3. **Workspace-narrowed default**: `workspaceDefaultTier = workspace.defaultPermissionTier ? minPermissionTier(workspace.defaultPermissionTier, trustedDefaultTier) : trustedDefaultTier`.
4. **Conversation override**: Owner-scoped choice in `conversation-defaults-s<s>.json`, clamped to `effectiveMaxTier`.
5. **Explicit call / review entrypoint**: When `intent === "review"`, `effectiveTier` is hard-pinned to `"read-only"`. Otherwise `effectiveTier = minPermissionTier(explicitTier ?? conversationTier ?? workspaceDefaultTier, effectiveMaxTier)`.
6. **Model -> effort compatibility (panel & `send` switches)**: When switching `model` in the control panel or on `send` without an explicit `effort`, an incompatible prior `effort` is reset to the newly selected model's default effort when a catalog is available.

### CAS preference writes from UI panels

- **`codex.command(s)`, `codex.windowsSandbox`, `codex.suppressNotify`, `acp.targets`, and `env` are strictly read-only over MCP.** Modifying executable paths or environment maps requires editing the trusted JSON file on disk.
- `app_set_global_preferences` (`_meta.ui.visibility: ["app"]` on UI-negotiated transports; omitted and rejected on non-UI transports) resolves the target path from the **caller's** `XDG_CONFIG_HOME` / `HOME`, requires `expectedRevision` (`sha256` of raw file bytes or `"absent"`), serializes writers via `<targetPath>.lock`, rejects concurrent edits with `CONFIG_REVISION_CONFLICT`, and updates global preferences (`defaultPermissionTier`, `maxPermissionTier`, `retainTranscripts`, `runtime`, `defaultModel`, `defaultEffort`, trusted `defaultTarget`, `targetDefaults`) while preserving unknown keys and sibling sections. Raising `maxPermissionTier` above the current global ceiling requires `confirmWidenCeiling: true`. Model-facing tools (`run`, `send`) remain strictly clamped to `effectiveMaxTier`.

### Validation failure semantics

- **Malformed JSON, invalid field values, or unmigrated legacy `subagents.json`** fail closed by throwing an explicit error in trusted configs.
- **Unknown keys** emit a once-per-key warning to `stderr` (`[hagency-subagent-config] Ignoring unknown configuration key ...`) and are preserved across panel preference patches.

## Configuration schema

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "retainTranscripts": true,
  "sessionIdleTtlMs": 1800000,
  "daemonIdleTtlMs": 600000,
  "maxActiveSessions": 16,
  "acp": {
    "runtime": "auto",
    "defaultTarget": "dsh",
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
        "env": { "CUSTOM_FLAG": "1" },
        "enforcesReadOnly": true,
        "description": "Custom internal ACP harness"
      }
    }
  },
  "codex": {
    "runtime": "auto",
    "windowsSandbox": "auto",
    "suppressNotify": true,
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    },
    "defaultModel": "gpt-5-codex",
    "defaultEffort": "high",
    "env": {}
  }
}
```

### Top-level fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `defaultPermissionTier` | `PermissionTier` | `"workspace-write"` | Default tier when `run` omits `permissionTier` and `intent !== "review"` (clamped to `effectiveMaxTier`). |
| `maxPermissionTier` | `PermissionTier` | `"workspace-write"` | Hard ceiling re-evaluated on every `run` and `send`. Model-facing tools cannot exceed it, and plugin/workspace configs can only narrow it. Widening above `"workspace-write"` requires `confirmWidenCeiling: true` or editing `~/.config/hagency/harness-plugins.json`. If tightened below an idle session's active tier and in-place downgrade is unsupported, `SessionPool` retires the handle and reports its retirement. |
| `retainTranscripts` | `boolean` | `true` | Re-evaluated on turn persistence and `finalizeClose`. When `true`, persists closed turn outputs and compacted timeline events under `<persistDir>/transcripts-s<s>/` (`7 d` TTL, `<= 64` closed sessions / `<= 64 MiB` total). When `false`, `finalizeClose` purges disk artifacts and routing stubs while keeping any undelivered final turn output in memory until first MCP read (up to `sessionIdleTtlMs`). |
| `sessionIdleTtlMs` | `number` | `1800000` (`30 min`) | Full inactivity timeout (`>= 5000` ms) for persistent (`keepOpen: true`) `idle` or abandoned `requires_action` sessions. Ephemeral sessions (`keepOpen: false`, the default on `run`) use `min(sessionIdleTtlMs, EPHEMERAL_IDLE_LINGER_MS)` (`3 min`) once settled, and are reclaimed first if `maxActiveSessions` is reached after output delivery. |
| `daemonIdleTtlMs` | `number` | `600000` (`10 min`) | Time (`>= 5000` ms, global config only) the shared daemon stays alive with `0` active sessions before exiting. |
| `maxActiveSessions` | `number` | `16` | Daemon-wide active child process cap (integer `>= 1`, global config only). |

### `acp` section

| Field | Type | Description |
| --- | --- | --- |
| `acp.runtime` | `RuntimePreference` | Default target runtime preference (`"auto"`, `"native"`, `"wsl"`, `"windows"`). |
| `acp.defaultTarget` | `string` | Preferred preset or custom target ID when `run` omits `target`. Fails fast if unknown or unavailable. |
| `acp.targetDefaults.<id>` | `{ defaultModel?, defaultEffort?, defaultPermissionTier? }` | Optional per-target model, reasoning effort (`^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$`), and permission defaults for built-in presets or custom targets. |
| `acp.targets.<id>` | `AcpTargetConfig` | Trusted custom ACP profile (`command`, optional `args`, `env`, `description`, `enforcesReadOnly`). Read-only over MCP. |

### `codex` section

| Field | Type | Description |
| --- | --- | --- |
| `codex.runtime` | `RuntimePreference` | Default runtime preference (`"auto"`, `"native"`, `"wsl"`, `"windows"`). |
| `codex.windowsSandbox` | `"auto" \| "mxc" \| "unelevated" \| "elevated" \| "inherit"` | Windows sandbox backend policy (default `"auto"`, read-only over MCP; see [Drivers](drivers.md)). |
| `codex.suppressNotify` | `boolean` | When `true` (default), passes `-c notify=[]` so desktop notification helpers do not spawn popups during headless subagent runs. Read-only over MCP. |
| `codex.command` / `codex.commands.{posix,windows}` | `string` | Explicit binary path overrides (`native` and `wsl` accepted as `posix` aliases). Read-only over MCP. |
| `codex.defaultModel` | `string` | Default model identifier passed when `run` omits `model`. |
| `codex.defaultEffort` | `string` | Default reasoning effort (`low`, `medium`, `high`, `xhigh`, etc.) passed on `turn/start` when `run` omits `effort`. |
| `codex.env` | `Record<string, string>` | Trusted extra environment variables merged into child Codex processes. Read-only over MCP. |

## Permission tiers

| Tier | Rank | Intended use | Enforcement summary |
| --- | --- | --- | --- |
| `read-only` | `0` | `/plan`, code/plan review (`intent="review"`), research | Codex `readOnly` sandbox (`networkAccess: false`, `approvalsReviewer: "user"`); ACP native `plan`/`read-only` isolation + verified in-workspace `read` containment only. |
| `workspace-write` | `1` | Standard coding with command approval | Verified reads and file writes/moves inside `cwd` + `additionalDirectories` allowed; shell commands and out-of-workspace operations escalate to `requires_action` (or auto-decline when `onApprovalRequest="deny"`). |
| `auto-review` | `2` | Autonomous workspace coding | Codex delegates escalations to native Guardian (`approvalsReviewer: "auto_review"`); ACP selects `accept-edits` / `auto` / `agent` runtime modes where supported alongside workspace path containment. |
| `full-access` | `3` | Explicitly opted-in unattended sandboxes | Codex `dangerFullAccess` + granular `approvalPolicy` (keeping `mcp_elicitations: true` and managed-network prompts active); ACP auto-allows single-option `allow_once` permissions while preserving multi-option Chooser Guard prompts. |

## Runtime selection (`runtime`)

| Value | Behavior |
| --- | --- |
| `auto` *(default)* | Prefers same-environment installations first and falls back on WSL to current-Windows-user binaries (`%USERPROFILE%`, Windows `PATH`, WinGet, IDE extension binaries) with path and filtered `WSLENV` bridging. |
| `native` | Restricts selection strictly to the host OS environment (`wsl`, `linux`, `darwin`, or `windows`). |
| `wsl` | Requires a Linux/WSL target binary (supported on WSL hosts). |
| `windows` | Explicitly selects a Windows target binary (native `win32` or WSL -> Windows interop). |
