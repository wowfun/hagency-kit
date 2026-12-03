# Harness Plugins

Language: English | [简体中文](README.zh-CN.md)

Shared TypeScript runtime and host plugin bundles for invoking coding harness **A** as a persistent, stateful, bidirectional subagent inside coding harness **B** across Linux, macOS, Windows, and WSL.

Targets speaking the [Agent Client Protocol (ACP)](https://agentclientprotocol.com) natively are wrapped via `@hagency/subagent-driver-acp` (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, and custom profiles), while OpenAI Codex is driven directly over `codex app-server --stdio` via `@hagency/subagent-driver-codex`. All active sessions share an on-demand local Session Daemon (`UDS` on POSIX/WSL, `Named Pipe` on Windows) with 4-tier permission mirroring, symlink-safe workspace containment, and per-conversation isolation.

## Installation and Antigravity plugins

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`. Build, validate, and install from `tools/harness-plugins`:

```sh
pnpm install
pnpm run build
pnpm run validate:agy

# Install into Antigravity (~/.gemini/config/plugins/)
agy plugin install ./plugins/agy-subagent-acp
agy plugin install ./plugins/agy-subagent-codex
```

| Plugin / Package | Target harnesses | Included capabilities |
| --- | --- | --- |
| [`plugins/agy-subagent-acp`](plugins/agy-subagent-acp/README.md) | `agy`, `dsh`, `opencode`, `codex-acp`, `gemini`, custom `acp.targets` | MCP server `acp` (`agy-subagent-acp_acp`), `subagent-acp` skill, `acp-worker` background agent, and `Stop` cancel hook |
| [`plugins/agy-subagent-codex`](plugins/agy-subagent-codex/README.md) | OpenAI `codex app-server --stdio` (WSL, Linux, macOS, Windows) | MCP server `codex` (`agy-subagent-codex_codex`), `subagent-codex` skill, `codex-worker` background agent, and `Stop` cancel hook |
| `packages/core` (`@hagency/subagent-core`) | Shared runtime | Detached Session Daemon, in-memory `SessionPool`, 4-tier permission & symlink policy, WSL/Windows interop, and process-group supervisor |
| `packages/driver-acp` (`@hagency/subagent-driver-acp`) | ACP targets | Tolerant NDJSON framing, preset discovery, runtime mode switching, verified `rawInput` permission checks, and `_session/steering` |
| `packages/driver-codex` (`@hagency/subagent-driver-codex`) | OpenAI Codex | Native + WSL->Windows discovery, jittered SQLite startup retry, `turn/steer`, ephemeral threads, and reverse approval/question RPCs |
| `packages/host-mcp` (`@hagency/subagent-host-mcp`) | MCP hosts | Zero-SDK stdio MCP server (per-call `_meta` conversation ownership + `notifications/cancelled`) and zero-import `Stop` hook |

> **Linux / WSL Desktop note:** `mcp_config.json` and `hooks.json` invoke `node` directly so the same plugin manifest runs natively on Windows, macOS, Linux, and WSL. If your desktop environment does not source `~/.nvm`, symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`).

## MCP tools and delegation modes

Both plugins expose an identical 10-tool stateful lifecycle:

```text
list_targets                      Discover installed binaries, runtimes, versions, and defaults
list_sessions                     Inspect active (or recently closed) sessions for this conversation
run        -> sessionId           Open a pooled session and run Turn 1 (bounded waitMs, default 45s)
resume     (sessionId, prompt)    Continue an idle session with optional per-turn permissionTier
steer      (sessionId, message)   Inject live mid-turn guidance (_session/steering or turn/steer)
wait       (sessionId, afterSeq)  Await turn completion or requires_action (up to 150s per call)
peek       (sessionId, afterSeq)  Read live thoughts/tools/deltas non-blockingly or page >256K output
respond    (sessionId, requestId) Resolve pending permission, user_input, or elicitation prompts
interrupt  (sessionId)            Cancel the active turn while keeping cooperative handles warm
close      (sessionId)            Terminate the session and reap its subprocess group immediately
```

- **Direct MCP calls**: Preferred for second-opinion code reviews, target checks, and interactive multi-turn orchestration with zero wrapper-agent token overhead.
- **Background bridge subagents (`acp-worker` / `codex-worker`)**: Invoke via `invoke_subagent` when running longer autonomous tasks in parallel; workers relay `requires_action` prompts via `send_message` and call `close` once one-off tasks settle.

## Host and target runtime matrix

| Host OS | `runtime="auto"` (default) | Explicit `runtime` overrides |
| --- | --- | --- |
| **WSL2** (`linux` with WSL interop) | Prefers same-environment **WSL** binaries first; automatically falls back to **current Windows user** binaries (`%USERPROFILE%`, Windows `PATH`, VS Code / Cursor `codex.exe`, `.cmd` shims) with bidirectional `/mnt/<drive>` path mapping and `WSLENV` bridging. | `"native"` / `"wsl"` (WSL binary only) or `"windows"` (Windows binary via interop). |
| **Linux / macOS / Native Windows (`win32`)** | Discovers and spawns same-OS binaries (`linux`, `darwin`, or `windows`). | `"native"` (or `"windows"` on `win32`). Launching WSL targets from native `win32` is not auto-bridged. |

## Quick workflows

```sh
# Run TypeScript project-reference build and hermetic Vitest suite
pnpm test

# Re-stage locked runtime bundles into plugins/* and run strict agy validation
pnpm run stage:agy
pnpm run validate:agy
```

Optional user defaults and custom ACP profiles live in `~/.config/hagency/subagents.json` (while `<workspace>/.agents/subagents.json` supports untrusted narrowing-only overrides; see [Configuration](docs/configuration.md)):

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "acp": {
    "defaultTarget": "dsh"
  },
  "codex": {
    "runtime": "auto",
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    }
  }
}
```

## Documentation

Authoritative specifications live in [Configuration](docs/configuration.md), [MCP tools](docs/mcp-tools.md), [Drivers](docs/drivers.md), [Architecture](docs/architecture.md), [Development](docs/development.md), and [Troubleshooting](docs/troubleshooting.md).
