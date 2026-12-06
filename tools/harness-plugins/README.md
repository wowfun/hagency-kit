# Harness Plugins

Language: English | [简体中文](README.zh-CN.md)

Shared TypeScript runtime, MCP Apps UI, and host plugin bundles for invoking coding harness **A** directly over MCP as a stateful, bidirectional subagent inside coding harness **B** across Linux, macOS, Windows, and WSL — with zero wrapper-LLM overhead.

Targets speaking the [Agent Client Protocol (ACP)](https://agentclientprotocol.com) natively are wrapped via `@hagency/subagent-driver-acp` (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, and custom profiles), while OpenAI Codex is driven directly over `codex app-server --stdio` via `@hagency/subagent-driver-codex`. All sessions share an on-demand local Session Daemon (versioned `UDS` on POSIX/WSL, versioned `Named Pipe` on Windows) with 4-tier permission clamping, symlink-safe workspace containment, owner-bound `RetainedTranscriptStore`, and interactive MCP App views in the Antigravity App.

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
| [`plugins/agy-subagent-acp`](plugins/agy-subagent-acp/README.md) | `agy`, `dsh`, `opencode`, `codex-acp`, `gemini`, custom `acp.targets` | MCP server `acp` (`agy-subagent-acp_acp`, `7+1` tools), inline Subagent Card + Side-Panel Live Transcript (`.acp-subagent`) + Control Panel, `subagent-acp` skill, and `Stop` cancel hook |
| [`plugins/agy-subagent-codex`](plugins/agy-subagent-codex/README.md) | OpenAI `codex app-server --stdio` (WSL, Linux, macOS, Windows) | MCP server `codex` (`agy-subagent-codex_codex`, `7+1` tools), inline Subagent Card + Side-Panel Live Transcript (`.codex-subagent`) + Control Panel, `subagent-codex` skill, and `Stop` cancel hook |
| `packages/core` (`@hagency/subagent-core`) | Shared runtime | Detached Session Daemon, `SessionPool` with unified `finalizeClose` & 3-minute ephemeral linger, `RetainedTranscriptStore`, 6-layer choice resolver, CAS config writer, 4-tier permission & symlink policy, WSL/Windows interop, and process-group supervisor |
| `packages/driver-acp` (`@hagency/subagent-driver-acp`) | ACP targets | Tolerant NDJSON framing, preset discovery, live `configOptions` sync, Chooser Guard, verified `rawInput` permission checks, and `_session/steering` |
| `packages/driver-codex` (`@hagency/subagent-driver-codex`) | OpenAI Codex | Native + WSL->Windows discovery, Windows 11 `mxc` AppContainer sandbox support, `model/list` catalog probe, `turn/steer`, and reverse approval/question RPCs |
| `packages/panel-ui` (`@hagency/subagent-panel-ui`) | MCP App hosts | Build-time single-file Preact + `@modelcontextprotocol/ext-apps` bundler (`card.html` & `panel.html`, zero staged browser `node_modules`) |
| `packages/host-mcp` (`@hagency/subagent-host-mcp`) | MCP hosts | Zero-SDK stdio MCP server (`io.modelcontextprotocol/ui` capability gating, `_meta` conversation ownership, `notifications/progress` heartbeats, `notifications/cancelled`) and fast-path `Stop` hook |

> **Linux / WSL Desktop note:** `mcp_config.json` and `hooks.json` invoke `node` directly for cross-platform portability. If your desktop environment does not source `~/.nvm`, symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`).

## Direct MCP delegation workflow

The host agent calls the 7 model-facing MCP tools directly (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`, plus `panel` on UI hosts):

- `run` mounts a single live Inline Subagent Card per turn (with **Open Live Transcript** into the right-hand Side Panel), supports `promptFile` so large plans or specs are read directly from disk without inline copying, and uses a `3 min` ephemeral linger window by default (`keepOpen: true` for full multi-turn retention via `send`).
- See [MCP tools](docs/mcp-tools.md) for the authoritative tool contracts, status table, parallel fan-out (`waitMs: 0`), detached wake notifications, and `onApprovalRequest` ("ask" \| "deny") rules.

## Configuration quick start

User defaults live in `~/.config/hagency/harness-plugins.json` (while `<workspace>/.agents/config/hagency/harness-plugins.json` supports untrusted narrowing-only overrides; see [Configuration](docs/configuration.md)):

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "acp": {
    "defaultTarget": "dsh"
  },
  "codex": {
    "runtime": "auto",
    "windowsSandbox": "auto",
    "defaultEffort": "high",
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    }
  }
}
```

## Documentation

Authoritative specifications live in [Configuration](docs/configuration.md), [MCP tools](docs/mcp-tools.md), [Drivers](docs/drivers.md), [Architecture](docs/architecture.md), [Development](docs/development.md), and [Troubleshooting](docs/troubleshooting.md).
