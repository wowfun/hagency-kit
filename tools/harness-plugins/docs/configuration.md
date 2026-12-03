# Configuration and directories

[Plugin guide](../README.md) | [Architecture](architecture.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Persistence and runtime directories

Configuration follows XDG conventions across Linux, macOS, WSL, and Windows, while ephemeral daemon IPC state lives on local OS-native filesystems (never on WSL `/mnt/*` DrvFs where `AF_UNIX` sockets are unsupported):

| Content | Path | Default / platform behavior |
| --- | --- | --- |
| Global trusted configuration | `$XDG_CONFIG_HOME/hagency/subagents.json` | `~/.config/hagency/subagents.json` resolved from the **calling client's** `XDG_CONFIG_HOME` / `HOME` (and passed via `--global-config` on daemon cold start for daemon-wide settings) |
| Plugin trusted configuration | `${PLUGIN_DATA}/config.json` | `~/.gemini/antigravity/plugins/<plugin-name>/config.json` in Antigravity |
| Workspace untrusted overrides | `<workspace>/.agents/subagents.json` | Regular files `<= 256 KiB` only; **narrowing-only** |
| POSIX / WSL daemon state dir | `$XDG_RUNTIME_DIR/hagency-subagent/` | `/tmp/hagency-subagent-<uid>/` (`0700`, UID-verified; skips `/mnt/*`) |
| Windows daemon state & pipe | `%TEMP%\hagency-subagent-<user>\` | Named pipe `\\.\pipe\hagency-subagent-<user>-v6` |
| Daemon lock & rolling log | `<stateDir>/daemon-v6.lock`, `daemon-v6.startup.log` | Ownership-token lock + async bounded `64 KiB` rolling tail log (`<= 16 KiB` per entry) |
| Process-group crash ledger | `<stateDir>/pids-v6/*.json` | Scoped per `DAEMON_PROTOCOL_VERSION` (`v6`) on POSIX/WSL (Windows uses kernel Job Objects) |

Active session state, `2 MiB` event rings, and settled outputs are held **in daemon memory only** — no wrapper chat transcripts are persisted to disk. Codex subagent threads start with `ephemeral: true`; native ACP harnesses (such as DeepSeek Harness under `$DSH_HOME`, default `~/.dsh`) own their own on-disk session storage independently of wrapper `close()`.

## Three-layer security merge order

`loadSubagentConfig()` merges three layers in strict trust order (cached by file `size:mtimeMs`):

1. **Global trusted config** (`~/.config/hagency/subagents.json`) — owns daemon-wide `daemonIdleTtlMs` and `maxActiveSessions`, plus global defaults, custom ACP target commands, and Codex binary/env overrides.
2. **Plugin trusted config** (`${PLUGIN_DATA}/config.json`) — overrides per-plugin defaults, `maxPermissionTier`, and target/command maps.
3. **Workspace untrusted config** (`<workspace>/.agents/subagents.json`) — treated as **untrusted repository input**:
   - Must be a regular file `<= 256 KiB` (oversized or non-regular files are ignored).
   - May **only narrow** `defaultPermissionTier` and `maxPermissionTier` (`minPermissionTier(trusted, workspace)` — a cloned repository can never widen permissions above user/plugin caps).
   - May select `acp.runtime`, `acp.defaultTarget`, `codex.runtime`, and `codex.defaultModel` from already-trusted presets/profiles, but **cannot** define `acp.targets`, `codex.command(s)`, or `env` maps.

### Validation failure semantics

- **Malformed JSON or invalid known field values** (for example, `maxPermissionTier: "read_only"` instead of `"read-only"`) **fail closed** by throwing an explicit error in trusted configs so typos never silently widen permissions.
- **Unknown keys** emit a once-per-key warning to `stderr` (`[hagency-subagent-config] Ignoring unknown configuration key ...`) and are ignored so newer config fields remain forward-compatible across versions.

## Configuration schema

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "sessionIdleTtlMs": 1800000,
  "daemonIdleTtlMs": 600000,
  "maxActiveSessions": 16,
  "acp": {
    "runtime": "auto",
    "defaultTarget": "dsh",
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
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    },
    "defaultModel": "gpt-5-codex",
    "env": {}
  }
}
```

### Top-level fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `defaultPermissionTier` | `PermissionTier` | `"workspace-write"` | Default tier when `run` omits `permissionTier` (automatically clamped to `maxPermissionTier`). |
| `maxPermissionTier` | `PermissionTier` | `"workspace-write"` | Hard ceiling re-evaluated on every `run` and `resume` call. If a configuration edit narrows `maxPermissionTier` below an idle session's active tier and the handle cannot switch in-place, `resume` closes and retires that handle. |
| `sessionIdleTtlMs` | `number` | `1800000` (`30 min`) | Inactivity timeout (`>= 5000` ms) before `idle` or abandoned `requires_action` sessions are closed automatically. |
| `daemonIdleTtlMs` | `number` | `600000` (`10 min`) | Time (`>= 5000` ms, global config only) the shared daemon stays alive with `0` active sessions before exiting. |
| `maxActiveSessions` | `number` | `16` | Daemon-wide active session cap (integer `>= 1`, global config only). |

### `acp` section

| Field | Type | Description |
| --- | --- | --- |
| `acp.runtime` | `RuntimePreference` | Default target runtime preference (`"auto"`, `"native"`, `"wsl"`, `"windows"`). |
| `acp.defaultTarget` | `string` | Preferred preset or custom target ID when `run` omits `target`. Throws an explicit error if configured to an unknown or unavailable target. |
| `acp.targets.<id>` | `AcpTargetConfig` | Trusted custom ACP profile (`command`, optional `args`, `env`, `description`, and `enforcesReadOnly` indicating whether the binary natively enforces read-only sandboxing without mode negotiation). |

### `codex` section

| Field | Type | Description |
| --- | --- | --- |
| `codex.runtime` | `RuntimePreference` | Default runtime preference (`"auto"`, `"native"`, `"wsl"`, `"windows"`). |
| `codex.command` | `string` | Shorthand host-native binary path override (maps to `windows` on `win32` and `posix` elsewhere). |
| `codex.commands.posix` | `string` | Explicit Linux / macOS / WSL `codex` binary path (`native` and legacy `wsl` remain accepted aliases). |
| `codex.commands.windows` | `string` | Explicit Windows `codex.exe` / `.cmd` path. On WSL, `C:\...` paths are automatically translated to `/mnt/c/...`. |
| `codex.defaultModel` | `string` | Default model identifier passed to `thread/start` when `run` omits `model`. |
| `codex.env` | `Record<string, string>` | Trusted extra environment variables merged into child Codex processes (bridged via `WSLENV` on WSL->Windows launches). |

## Permission tiers

| Tier | Rank | Intended host mode | Behavior |
| --- | --- | --- | --- |
| `read-only` | `0` | `/plan`, architecture review, code audit, research | Codex runs inside its native `readOnly` sandbox (`networkAccess: false`); ACP targets launch/switch into native read-only/plan isolation (`DSH_PERMISSION_MODE=read-only`, `OPENCODE_PERMISSION`, or `plan` mode) and auto-approve client-side `read` permission prompts only when verified inside `cwd` + `additionalDirectories` (escalating out-of-workspace reads, all writes/deletes, and commands to `requires_action`). |
| `workspace-write` | `1` | Standard feature/bugfix coding | Verified reads and file writes/moves inside `cwd` + `additionalDirectories` allowed; out-of-workspace reads/writes, shell execution, and unverified operations escalate to `requires_action`. |
| `auto-review` | `2` | Autonomous workspace coding + non-destructive edits | Same client-side path containment as `workspace-write`, while selecting `accept-edits` / `agent` runtime modes on ACP targets that advertise them. |
| `full-access` | `3` | Explicitly trusted sandboxes / containers | Auto-approves tool/command requests within child session (still clamped by `maxPermissionTier`, which defaults to `"workspace-write"`). |

## Runtime selection (`runtime`)

| Value | Behavior |
| --- | --- |
| `auto` *(default)* | Prefers same-environment installations first (for example, WSL `codex` when running inside WSL) and falls back automatically on WSL to Windows installations (`%USERPROFILE%`, Windows `PATH`, VS Code / Cursor extension binaries) with path and `WSLENV` bridging. |
| `native` | Restricts selection strictly to the host OS environment (`wsl` on WSL, `linux` on Linux, `darwin` on macOS, `windows` on native Windows) with no cross-OS fallback. |
| `wsl` | Requires a Linux/WSL target binary (supported on WSL hosts). |
| `windows` | Explicitly selects a Windows target binary (native `win32` or WSL -> Windows interop). |
